from __future__ import annotations

import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))

from production_readiness_diagnostics import evaluate_readiness, render_text  # noqa: E402


def service_ready() -> dict:
    return {"ready": True, "state": "ready", "attention": [], "ts": "2026-11-14T17:25:43Z"}


def kernel_fixture(*, active: int = 0, healthy: int = 0, degraded: int = 0) -> dict:
    return {
        "state": "blocked",
        "overview": {
            "active_session_count": active,
            "adaptive_session_counts": {"healthy": healthy, "degraded": degraded},
            "task_counts": {"pending": 0, "running": 0, "failed": 0},
        },
        "active_sessions": [],
        "adaptive_sessions": [],
    }


def degraded_fixture(reasons: list[str]) -> dict:
    kernel = kernel_fixture(active=1, degraded=1)
    kernel["active_sessions"] = [{"session_id": "real-worker", "metadata": {"last_tick_ok": True, "current_task_id": None}}]
    kernel["adaptive_sessions"] = [{"session_id": "real-worker", "adaptive_state": "degraded", "adaptive_reasons": reasons}]
    return kernel


class ReadinessDiagnosticsTests(unittest.TestCase):
    def test_healthy_closed_session_idle_queue_does_not_fake_active_acceptance(self) -> None:
        kernel = kernel_fixture()
        kernel["closed_sessions"] = [{"session_id": "finished-worker", "status": "closed", "total_completed": 1}]
        before = copy.deepcopy(kernel)
        result = evaluate_readiness(service_ready(), kernel)
        self.assertTrue(result["local_service_readiness"]["ready"])
        executor = result["strict_executor_acceptance"]
        self.assertFalse(executor["accepted"])
        self.assertEqual(executor["reason"], "no_active_session")
        self.assertEqual(executor["current_work"], "idle")
        self.assertEqual(executor["adaptive_health"], "inactive")
        self.assertEqual(kernel, before)
        self.assertEqual(result["full_production_doctor_result"], "not_evaluated")

    def test_active_proven_session_passes_existing_executor_gate(self) -> None:
        result = evaluate_readiness(service_ready(), kernel_fixture(active=1, healthy=1))
        self.assertTrue(result["strict_executor_acceptance"]["accepted"])
        self.assertEqual(result["strict_executor_acceptance"]["reason"], "active_proven_session")

    def test_active_evidence_blocked_session_remains_degraded_and_blocked(self) -> None:
        reasons = ["1 recent failed task signal(s) still need recovery.", "1 recent evidence-blocked completion(s) still need recovery."]
        result = evaluate_readiness(service_ready(), degraded_fixture(reasons))
        self.assertTrue(result["local_service_readiness"]["ready"])
        executor = result["strict_executor_acceptance"]
        self.assertFalse(executor["accepted"])
        self.assertEqual(executor["adaptive_health"], "degraded")
        self.assertEqual(executor["recoverable_session_count"], 0)
        self.assertEqual(executor["degraded_sessions"][0]["reasons"], reasons)
        self.assertIn("evidence-blocked", render_text(result))

    def test_stale_runtime_is_not_hidden_by_a_proven_executor(self) -> None:
        ready = {"ready": False, "state": "not_ready", "attention": ["autonomy_maintain.stale"], "autonomy_maintain": {"stale": True}}
        result = evaluate_readiness(ready, kernel_fixture(active=1, healthy=1))
        self.assertFalse(result["local_service_readiness"]["ready"])
        self.assertIn("autonomy_maintain.stale", result["local_service_readiness"]["attention"])
        self.assertTrue(result["strict_executor_acceptance"]["accepted"])
        self.assertIn("local service readiness: not_ready", render_text(result))

    def test_existing_recoverable_failure_exception_is_preserved(self) -> None:
        result = evaluate_readiness(service_ready(), degraded_fixture(["2 recent failed task signal(s) still need recovery."]))
        self.assertTrue(result["strict_executor_acceptance"]["accepted"])
        self.assertEqual(result["strict_executor_acceptance"]["recoverable_session_count"], 1)
        self.assertEqual(result["strict_executor_acceptance"]["adaptive_health"], "degraded")

    def test_recovery_exception_stays_narrow(self) -> None:
        for reason in ["3 recent failed task signal(s) still need recovery.", "unknown failure", "1 recent evidence-blocked completion(s) still need recovery."]:
            with self.subTest(reason=reason):
                result = evaluate_readiness(service_ready(), degraded_fixture([reason]))
                self.assertFalse(result["strict_executor_acceptance"]["accepted"])
        for metadata in [{"last_tick_ok": False}, {"last_tick_ok": True, "current_task_id": "still-running"}]:
            with self.subTest(metadata=metadata):
                kernel = degraded_fixture(["1 recent failed task signal(s) still need recovery."])
                kernel["active_sessions"][0]["metadata"] = metadata
                self.assertFalse(evaluate_readiness(service_ready(), kernel)["strict_executor_acceptance"]["accepted"])

    def test_one_proven_session_does_not_hide_another_degraded_session(self) -> None:
        kernel = degraded_fixture(["1 recent evidence-blocked completion(s) still need recovery."])
        kernel["overview"]["active_session_count"] = 2
        kernel["overview"]["adaptive_session_counts"]["healthy"] = 1
        executor = evaluate_readiness(service_ready(), kernel)["strict_executor_acceptance"]
        self.assertTrue(executor["accepted"], "preserve the existing at-least-one acceptance gate")
        self.assertEqual(executor["adaptive_health"], "degraded")
        self.assertEqual(len(executor["degraded_sessions"]), 1)

    def test_missing_kernel_is_not_checked_and_missing_work_counts_are_unknown(self) -> None:
        self.assertIsNone(evaluate_readiness(service_ready())["strict_executor_acceptance"]["accepted"])
        kernel = kernel_fixture()
        del kernel["overview"]["task_counts"]
        self.assertEqual(evaluate_readiness(service_ready(), kernel)["strict_executor_acceptance"]["current_work"], "unknown")

    def test_cli_reports_without_mutating_input_and_enforces_only_executor_when_requested(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            ready_path, kernel_path = Path(directory) / "ready.json", Path(directory) / "kernel.json"
            ready_path.write_text(json.dumps(service_ready()))
            for healthy, expected_exit in [(0, 1), (1, 0)]:
                kernel_path.write_text(json.dumps(kernel_fixture(active=healthy, healthy=healthy)))
                before = (ready_path.read_bytes(), kernel_path.read_bytes())
                args = [sys.executable, str(SCRIPTS / "production_readiness_diagnostics.py"), "--ready", str(ready_path), "--kernel", str(kernel_path)]
                report = subprocess.run(args, capture_output=True, text=True)
                self.assertEqual(report.returncode, 0, report.stderr)
                self.assertEqual(json.loads(report.stdout)["strict_executor_acceptance"]["accepted"], bool(healthy))
                enforced = subprocess.run(args + ["--enforce-executor", "--format", "text"], capture_output=True, text=True)
                self.assertEqual(enforced.returncode, expected_exit, enforced.stderr)
                self.assertEqual((ready_path.read_bytes(), kernel_path.read_bytes()), before)

    def test_cli_rejects_non_object_snapshot(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "invalid.json"
            path.write_text("[]")
            result = subprocess.run([sys.executable, str(SCRIPTS / "production_readiness_diagnostics.py"), "--ready", str(path)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 2)
            self.assertIn("must contain a JSON object", result.stderr)


if __name__ == "__main__":
    unittest.main()
