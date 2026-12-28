import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gemini_bridge
from bridge_common import build_context


class GeminiRetirementTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.marker = self.root / "cli-started"
        self.cli = self.root / "gemini"
        self.cli.write_text(f"#!/bin/sh\nprintf started > '{self.marker}'\nprintf 'fixture response\\n'\n")
        self.cli.chmod(0o755)
        patch = mock.patch.dict(os.environ, {"HOME": str(self.root), "PATH": "/usr/bin:/bin", "TRICHAT_GEMINI_EXECUTABLE": str(self.cli), "TRICHAT_BRIDGE_MAX_RETRIES": "0"}, clear=True)
        patch.start(); self.addCleanup(patch.stop)
        self.context = build_context({"workspace": str(self.root), "objective": "local fixture"}, "gemini")

    def test_clean_cli_is_preserved_without_any_api_fallback(self):
        with mock.patch.object(gemini_bridge, "run_gemini_api", side_effect=AssertionError("API forbidden")):
            result = gemini_bridge.run_gemini(self.context)
        self.assertEqual(result.output, "fixture response")
        self.assertTrue(self.marker.exists())

    def test_cli_failure_does_not_fall_back_to_api(self):
        with mock.patch.object(gemini_bridge, "run_gemini_cli", side_effect=RuntimeError("fixture failure")), mock.patch.object(gemini_bridge, "run_gemini_api") as api:
            with self.assertRaisesRegex(RuntimeError, "fixture failure"):
                gemini_bridge.run_gemini(self.context)
            api.assert_not_called()

    def test_leftover_api_or_vertex_env_refuses_before_starting_cli(self):
        for key, value in [("GEMINI_API_KEY", "fixture-key"), ("GOOGLE_API_KEY", "fixture-key"), ("GOOGLE_APPLICATION_CREDENTIALS", "/fixture/adc.json"), ("GOOGLE_VERTEX_BASE_URL", "http://127.0.0.1:4000"), ("GOOGLE_GENAI_USE_VERTEXAI", "true")]:
            with self.subTest(key=key), mock.patch.dict(os.environ, {key: value}):
                with self.assertRaisesRegex(RuntimeError, "retired"):
                    gemini_bridge.run_gemini(self.context)
                self.assertEqual(os.environ[key], value, "Do not mutate parent environment")
                self.assertFalse(self.marker.exists())

    def test_saved_vertex_auth_refuses_but_browser_login_cli_remains_allowed(self):
        folder = self.root / ".gemini"; folder.mkdir()
        settings = folder / "settings.json"
        settings.write_text(json.dumps({"security": {"auth": {"selectedType": "vertex-ai"}}}))
        with self.assertRaisesRegex(RuntimeError, "retired"):
            gemini_bridge.run_gemini(self.context)
        self.assertFalse(self.marker.exists())
        settings.write_text(json.dumps({"security": {"auth": {"selectedType": "oauth-personal"}}}))
        self.assertEqual(gemini_bridge.run_gemini(self.context).output, "fixture response")

    def test_explicit_api_and_direct_helper_refuse_without_opt_in(self):
        with mock.patch.dict(os.environ, {"TRICHAT_GEMINI_MODE": "api"}), mock.patch.object(gemini_bridge, "post_json_request") as request:
            with self.assertRaisesRegex(RuntimeError, "retired"):
                gemini_bridge.run_gemini(self.context)
            with self.assertRaisesRegex(RuntimeError, "retired"):
                gemini_bridge.run_gemini_api(self.context, api_key="fixture-key")
            request.assert_not_called()
            self.assertFalse(self.marker.exists())

    def test_malformed_cli_settings_fail_before_execution(self):
        folder = self.root / ".gemini"; folder.mkdir()
        (folder / "settings.json").write_text("{invalid json")
        with self.assertRaisesRegex(RuntimeError, "Cannot verify"):
            gemini_bridge.run_gemini(self.context)
        self.assertFalse(self.marker.exists())

    def test_workspace_api_auth_is_checked_separately_from_global_home(self):
        workspace = self.root / "project"; workspace.mkdir()
        folder = workspace / ".gemini"; folder.mkdir()
        (folder / "settings.json").write_text(json.dumps({"selectedAuthType": "gemini-api-key"}))
        context = build_context({"workspace": str(workspace)}, "gemini")
        with self.assertRaisesRegex(RuntimeError, "retired"):
            gemini_bridge.run_gemini(context)
        self.assertFalse(self.marker.exists())

    def test_separately_selected_legacy_mode_preserves_api_failure(self):
        with mock.patch.dict(os.environ, {"TRICHAT_GEMINI_API_ENABLED": "1", "TRICHAT_GEMINI_MODE": "api", "GEMINI_API_KEY": "fixture-key"}), mock.patch.object(gemini_bridge, "post_json_request", side_effect=RuntimeError("fixture legacy outage")) as request:
            with self.assertRaisesRegex(RuntimeError, "fixture legacy outage"):
                gemini_bridge.run_gemini(self.context)
            request.assert_called_once()


if __name__ == "__main__":
    unittest.main()
