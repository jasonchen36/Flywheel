from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).parent.parent
HAS_BUN = shutil.which("bun") is not None


@pytest.mark.skipif(not HAS_BUN, reason="bun is required for TypeScript hook tests")
def test_loop_detector_builtin_selftest() -> None:
    res = subprocess.run(
        ["bun", str(ROOT / "hooks" / "LoopDetector.hook.ts"), "--selftest"],
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert res.returncode == 0, res.stderr or res.stdout
    assert "SELFTEST: PASS" in res.stdout


@pytest.mark.skipif(not HAS_BUN, reason="bun is required for TypeScript hook tests")
def test_slop_escape_hatch_guard_blocks_and_exempts() -> None:
    script = str(ROOT / "hooks" / "SlopEscapeHatchGuard.hook.ts")

    # Blocks unticketed deferred-work comment in non-test source file
    bad = json.dumps(
        {
            "tool_name": "Edit",
            "tool_input": {
                "file_path": "src/service.ts",
                "old_string": "const x = 1;",
                "new_string": "const x = 1;\n// TODO: fix later",
            },
        }
    )
    res_bad = subprocess.run(["bun", script], input=bad, capture_output=True, text=True, timeout=10)
    assert res_bad.returncode == 2
    assert "SlopEscapeHatchGuard/unticketed-todo" in res_bad.stderr

    # Allows ticketed comment
    good = json.dumps(
        {
            "tool_name": "Edit",
            "tool_input": {
                "file_path": "src/service.ts",
                "old_string": "const x = 1;",
                "new_string": "const x = 1;\n// TODO(ENG-42): remove after migration",
            },
        }
    )
    res_good = subprocess.run(["bun", script], input=good, capture_output=True, text=True, timeout=10)
    assert res_good.returncode == 0

    # Exempts test files
    test_file = json.dumps(
        {
            "tool_name": "Write",
            "tool_input": {
                "file_path": "tests/service.test.ts",
                "content": "// TODO: fixture\n",
            },
        }
    )
    res_test = subprocess.run(["bun", script], input=test_file, capture_output=True, text=True, timeout=10)
    assert res_test.returncode == 0


@pytest.mark.skipif(not HAS_BUN, reason="bun is required for TypeScript hook tests")
def test_commit_verification_gate_and_report(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "-C", str(repo), "init", "-q"], check=True)
    (repo / "app.py").write_text("def f():\n    return 1\n")
    (repo / "tests").mkdir()
    (repo / "tests" / "test_app.py").write_text("import time\ndef test_x():\n    time.sleep(1)\n    assert True\n")
    subprocess.run(["git", "-C", str(repo), "add", "app.py", "tests/test_app.py"], check=True)

    harness_home = tmp_path / "harness"
    env = {**os.environ, "HARNESS_HOME": str(harness_home), "COMMIT_VERIFY_MODE": "enforce"}
    payload = json.dumps(
        {
            "session_id": "sess-1",
            "cwd": str(repo),
            "tool_name": "Bash",
            "tool_input": {"command": f"git -C {repo} commit -m 'wip'"},
        }
    )
    script = str(ROOT / "hooks" / "CommitVerificationGate.hook.ts")

    # Blocks #1 and #2, then 3rd opens circuit breaker
    r1 = subprocess.run(["bun", script], input=payload, env=env, capture_output=True, text=True, timeout=10)
    assert r1.returncode == 2
    assert "flaky-sleep" in r1.stderr
    assert "unverified-commit" in r1.stderr

    r2 = subprocess.run(["bun", script], input=payload, env=env, capture_output=True, text=True, timeout=10)
    assert r2.returncode == 2
    assert "(2/2 before circuit breaker)" in r2.stderr

    r3 = subprocess.run(["bun", script], input=payload, env=env, capture_output=True, text=True, timeout=10)
    assert r3.returncode == 0

    # Telemetry report summarizes observations cleanly
    rep = subprocess.run(
        ["bun", str(ROOT / "tools" / "verification-harness-report.ts"), "--days", "7"],
        env=env,
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert rep.returncode == 0
    assert "Total commits observed: 3" in rep.stdout
    assert "allow-circuit-breaker: 1" in rep.stdout


def test_pr_request_changes_gate_blocks_zero_approvals_and_allows_existing_approval() -> None:
    script = str(ROOT / "hooks" / "PRRequestChangesGate.hook.sh")
    payload = json.dumps(
        {
            "tool_name": "Bash",
            "tool_input": {
                "command": "gh pr review 123 -R owner/repo --request-changes -b 'bug'"
            },
        }
    )
    env0 = {**os.environ, "ALLOW_PR_RC_GATE_MOCK": "1", "PR_RC_GATE_MOCK_APPROVALS": "0"}
    r0 = subprocess.run(["bash", script], input=payload, env=env0, capture_output=True, text=True, timeout=10)
    assert r0.returncode == 2
    assert "BLOCKED by PRRequestChangesGate" in r0.stdout

    env1 = {**os.environ, "ALLOW_PR_RC_GATE_MOCK": "1", "PR_RC_GATE_MOCK_APPROVALS": "1"}
    r1 = subprocess.run(["bash", script], input=payload, env=env1, capture_output=True, text=True, timeout=10)
    assert r1.returncode == 0

    # Non-target command with shell operators passes cleanly
    non_target = json.dumps(
        {"tool_name": "Bash", "tool_input": {"command": "ls /tmp && echo done"}}
    )
    r_nt = subprocess.run(["bash", script], input=non_target, env=env0, capture_output=True, text=True, timeout=10)
    assert r_nt.returncode == 0
