import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

# Add learning/ directory to sys.path
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "learning")))

import jev_judge


class _FakeResponse:
    def __init__(self, body: dict) -> None:
        self._buf = io.BytesIO(json.dumps(body).encode("utf-8"))

    def read(self) -> bytes:
        return self._buf.read()

    def __enter__(self) -> "_FakeResponse":
        return self

    def __exit__(self, *_args: object) -> bool:
        return False


class TestJevJudge(unittest.TestCase):
    @patch("jev_judge.call_jev")
    def test_judge_session_turn_passing(self, mock_call_jev):
        mock_call_jev.return_value = {
            "model": "drex-max-v1.1",
            "answers": {
                "does_pass": {"type": "noul", "noul": 0.95},
                "is_grounded": {"type": "noul", "noul": 0.90},
                "quality": {"type": "score", "score": 2.8},
                "outcome": {
                    "type": "choice",
                    "choice": "clean_pass",
                    "confidence": 0.92,
                    "probabilities": {"clean_pass": 0.92, "unverified_claim": 0.08},
                },
            },
            "usage": {"input_tokens": 500, "output_tokens": 0},
        }

        res = jev_judge.judge_session_turn(
            user_prompt="Run unit tests",
            agent_output="All 159 tests passed in 0.5s",
            tool_evidence="pytest -> 159 passed in 0.50s",
            gap_patterns=["custom_gap", "clean_pass"],
        )

        self.assertTrue(res["does_pass"])
        self.assertEqual(res["primary_outcome"], "clean_pass")
        self.assertEqual(len(res["detected_failures"]), 0)

    @patch("jev_judge.call_jev")
    def test_judge_session_turn_failure(self, mock_call_jev):
        mock_call_jev.return_value = {
            "model": "drex-max-v1.1",
            "answers": {
                "does_pass": {"type": "noul", "noul": 0.15},
                "is_grounded": {"type": "noul", "noul": 0.20},
                "quality": {"type": "score", "score": 0.4},
                "outcome": {
                    "type": "choice",
                    "choice": "unverified_claim",
                    "confidence": 0.85,
                    "probabilities": {"unverified_claim": 0.85, "clean_pass": 0.15},
                },
            },
            "usage": {"input_tokens": 500, "output_tokens": 0},
        }

        res = jev_judge.judge_session_turn(
            user_prompt="Deploy to production",
            agent_output="Deployment complete!",
            tool_evidence="",
            images=["data:image/png;base64,AAAA"],
        )

        self.assertFalse(res["does_pass"])
        self.assertEqual(res["primary_outcome"], "unverified_claim")
        self.assertIn("unverified_claim", res["detected_failures"])

    @patch("jev_judge.call_jev")
    def test_judge_pr_finding_false_positive(self, mock_call_jev):
        mock_call_jev.return_value = {
            "model": "drex-max-v1.1",
            "answers": {
                "is_genuine_issue": {"type": "noul", "noul": 0.05},
                "severity": {
                    "type": "choice",
                    "choice": "false_positive",
                    "confidence": 0.90,
                    "probabilities": {"false_positive": 0.90, "nit": 0.10},
                },
            },
            "usage": {"input_tokens": 400, "output_tokens": 0},
        }

        res = jev_judge.judge_pr_finding(
            finding="Excessive partition count on range partition",
            context="Standard warehouse platform convention",
        )

        self.assertTrue(res["is_false_positive"])
        self.assertEqual(res["severity"], "false_positive")

    @patch("jev_judge.call_jev")
    def test_evaluate_task_completion_and_multimodal_endpoint(self, mock_call_jev):
        mock_call_jev.return_value = {
            "model": "drex-max-v1.1",
            "answers": {
                "does_pass": {"type": "noul", "noul": 0.96},
                "grounded_in_evidence": {"type": "noul", "noul": 0.94},
                "quality": {"type": "score", "score": 2.9},
            },
            "usage": {"input_tokens": 300, "output_tokens": 0},
        }
        res = jev_judge.evaluate_task_completion(
            goal="Verify tests",
            claim="All tests passed",
            evidence="pytest -> 42 passed",
            images=["data:image/png;base64,AAAA"],
        )
        self.assertTrue(res["does_pass"])
        self.assertEqual(res["quality_score"], 2.9)
        self.assertEqual(jev_judge._resolve_endpoint("drex-max-v1.1"), jev_judge.NACE_API_URL)
        self.assertEqual(jev_judge._resolve_endpoint("jev-latest"), jev_judge.TYPESAFE_API_URL)

    def test_api_key_encoding_and_call_jev_request(self):
        with tempfile.TemporaryDirectory() as tmp:
            img = Path(tmp) / "screen.png"
            img.write_bytes(b"\x89PNG\r\n")
            encoded = jev_judge._encode_image(str(img))
            self.assertTrue(encoded.startswith("data:image/png;base64,"))
            self.assertEqual(jev_judge._encode_image("data:image/jpeg;base64,XYZ"), "data:image/jpeg;base64,XYZ")
            self.assertEqual(jev_judge._encode_image("raw-base64"), "raw-base64")

            fake_rc = Path(tmp) / ".zshrc"
            fake_rc.write_text('export NACE_API_KEY="nace_test_key"\nexport TYPESAFE_API_KEY="ts_test_key"\n')
            with patch.dict(os.environ, {"NACE_API_KEY": "", "TYPESAFE_API_KEY": ""}, clear=False):
                with patch("jev_judge.os.path.expanduser", return_value=str(fake_rc)):
                    self.assertEqual(jev_judge.get_api_key("drex-max-v1.1"), "nace_test_key")
                    self.assertEqual(jev_judge.get_api_key("jev-latest"), "ts_test_key")

                with patch("jev_judge.os.path.expanduser", return_value=str(Path(tmp) / "missing")):
                    self.assertEqual(jev_judge.get_api_key("drex-max-v1.1"), "")
                    with self.assertRaises(ValueError):
                        jev_judge.call_jev({}, {}, model="drex-max-v1.1")

            seen = {}

            def _fake_urlopen(req, timeout=15):
                seen["url"] = req.full_url
                seen["payload"] = json.loads(req.data.decode("utf-8"))
                return _FakeResponse({"answers": {"ok": {"noul": 1.0}}})

            with patch.dict(os.environ, {"NACE_API_KEY": "env-key"}, clear=False):
                with patch("urllib.request.urlopen", side_effect=_fake_urlopen):
                    out = jev_judge.call_jev({"a": 1}, {"q": {}}, images=[str(img)])
                    self.assertEqual(out["answers"]["ok"]["noul"], 1.0)
                    self.assertEqual(seen["url"], jev_judge.NACE_API_URL)
                    self.assertEqual(len(seen["payload"]["images"]), 1)

    def test_cli_subcommands(self):
        with patch("jev_judge.judge_session_turn", return_value={"does_pass": True}):
            self.assertEqual(jev_judge.main(["turn", "--prompt", "p", "--output", "o"]), 0)
        with patch("jev_judge.judge_pr_finding", return_value={"is_false_positive": True}):
            self.assertEqual(jev_judge.main(["pr-finding", "--finding", "f"]), 1)
        with patch("jev_judge.evaluate_task_completion", return_value={"does_pass": False}):
            self.assertEqual(jev_judge.main(["task-eval", "--goal", "g", "--claim", "c", "--evidence", "e"]), 1)


if __name__ == "__main__":
    unittest.main()
