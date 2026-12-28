#!/usr/bin/env python3
"""Read-only interpretation of captured readiness and kernel snapshots.

Service readiness and active-executor acceptance are separate observations.
This helper neither probes services nor establishes full production readiness.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any


def _record(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _count(value: Any) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else 0


def evaluate_readiness(ready: dict, kernel: dict | None = None) -> dict:
    attention = [str(item) for item in (ready.get("attention") or []) if item]
    service = {
        "source": "/ready",
        "observed_at": ready.get("ts"),
        "ready": ready.get("ready") is True,
        "state": "ready" if ready.get("ready") is True else "not_ready",
        "attention": attention,
    }
    result = {
        "diagnostic_version": 1,
        "scope": "captured_snapshots_only",
        "full_production_doctor_result": "not_evaluated",
        "local_service_readiness": service,
        "strict_executor_acceptance": {
            "accepted": None,
            "state": "not_checked",
            "reason": "kernel_snapshot_not_available",
        },
    }
    if kernel is None:
        return result

    overview = _record(kernel.get("overview"))
    adaptive = _record(overview.get("adaptive_session_counts"))
    active_count = _count(overview.get("active_session_count"))
    healthy = _count(adaptive.get("healthy"))
    degraded = _count(adaptive.get("degraded"))
    sessions = {
        str(entry.get("session_id") or ""): entry
        for entry in (kernel.get("active_sessions") or [])
        if isinstance(entry, dict)
    }
    recoverable = 0
    degraded_sessions = []
    for entry in (kernel.get("adaptive_sessions") or []):
        if not isinstance(entry, dict) or entry.get("adaptive_state") != "degraded":
            continue
        reasons = [str(reason).strip() for reason in (entry.get("adaptive_reasons") or []) if str(reason).strip()]
        session_id = str(entry.get("session_id") or "")
        degraded_sessions.append({"session_id": session_id, "reasons": reasons})
        # Preserve Doctor's existing narrow recovery exception. Evidence blocks
        # and other failure reasons must not be relabeled as recoverable.
        if not reasons or any("recent failed task signal(s) still need recovery" not in reason for reason in reasons):
            continue
        if any(not reason.split(" ", 1)[0].isdigit() or int(reason.split(" ", 1)[0]) > 2 for reason in reasons):
            continue
        session = sessions.get(session_id)
        if not isinstance(session, dict):
            continue
        metadata = _record(session.get("metadata"))
        if metadata.get("last_tick_ok") is not True:
            continue
        current_task_id = metadata.get("current_task_id")
        if isinstance(current_task_id, str) and current_task_id.strip():
            continue
        recoverable += 1

    accepted = active_count >= 1 and (healthy >= 1 or recoverable >= 1)
    task_counts = _record(overview.get("task_counts"))
    pending, running = task_counts.get("pending"), task_counts.get("running")
    valid_work_counts = all(isinstance(value, int) and not isinstance(value, bool) and value >= 0 for value in (pending, running))
    queue = "unknown" if not valid_work_counts else "running" if running else "pending" if pending else "idle"
    result["strict_executor_acceptance"] = {
        "source": "kernel.summary",
        "accepted": accepted,
        "state": "accepted" if accepted else "blocked",
        "reason": "active_proven_session" if healthy and accepted else
                  "recoverable_degraded_active_session" if accepted else
                  "no_active_session" if active_count < 1 else "no_healthy_or_recoverable_active_session",
        "adaptive_health": "degraded" if degraded else "healthy" if healthy else "unproven" if active_count else "inactive",
        "active_session_count": active_count,
        "healthy_session_count": healthy,
        "degraded_session_count": degraded,
        "recoverable_session_count": recoverable,
        "degraded_sessions": degraded_sessions,
        "current_work": queue,
        "failed_task_count": _count(task_counts.get("failed")),
        "kernel_state": kernel.get("state"),
    }
    return result


def render_text(result: dict) -> str:
    service = result["local_service_readiness"]
    executor = result["strict_executor_acceptance"]
    lines = [
        "[production] local service readiness: "
        f"{service['state']} source=/ready observed_at={service['observed_at'] or 'unknown'} "
        f"attention={','.join(service['attention']) or 'none'}",
        "[production] strict active-executor acceptance: "
        f"{executor['state']} reason={executor['reason']}",
    ]
    if executor["accepted"] is not None:
        lines.append(
            f"[production] kernel state: {executor['kernel_state']} "
            f"active_sessions={executor['active_session_count']} "
            f"healthy={executor['healthy_session_count']} degraded={executor['degraded_session_count']} "
            f"recoverable={executor['recoverable_session_count']} current_work={executor['current_work']}"
        )
        for entry in executor["degraded_sessions"]:
            lines.append(f"[production] executor degradation: session={entry['session_id']} reasons={'; '.join(entry['reasons'])}")
    return "\n".join(lines)


def _read_json(path: Path) -> dict:
    value = json.loads(path.read_text())
    if not isinstance(value, dict):
        raise ValueError(f"{path.name} must contain a JSON object")
    return value


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ready", required=True, type=Path, help="Captured /ready JSON file")
    parser.add_argument("--kernel", type=Path, help="Captured kernel.summary JSON file")
    parser.add_argument("--format", choices=("text", "json"), default="json")
    parser.add_argument("--enforce-executor", action="store_true", help="Apply the existing active-executor exit gate only; this is not the full Doctor")
    args = parser.parse_args()
    try:
        result = evaluate_readiness(_read_json(args.ready), _read_json(args.kernel) if args.kernel else None)
    except (OSError, ValueError, TypeError) as error:
        parser.error(str(error))
    print(render_text(result) if args.format == "text" else json.dumps(result, sort_keys=True))
    return int(args.enforce_executor and result["strict_executor_acceptance"]["accepted"] is not True)


if __name__ == "__main__":
    raise SystemExit(main())
