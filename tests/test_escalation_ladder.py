from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).parent.parent
LEARNING = ROOT / "learning"
sys.path.insert(0, str(LEARNING))

import escalation_ladder
from review_store import load_reviews


def _seed_state(
    state_dir: Path,
    *,
    effectiveness: dict | None = None,
    enforcement: dict | None = None,
    ace: dict | None = None,
) -> None:
    state_dir.mkdir(parents=True, exist_ok=True)
    if effectiveness is not None:
        (state_dir / "effectiveness_scores.json").write_text(json.dumps(effectiveness))
    if enforcement is not None:
        (state_dir / "enforcement_config.json").write_text(json.dumps(enforcement))
    if ace is not None:
        (state_dir / "ace_playbook.json").write_text(json.dumps(ace))


def test_load_json_dict_handles_missing_corrupt_and_non_dict(tmp_path: Path) -> None:
    missing = tmp_path / "missing.json"
    assert escalation_ladder._load_json_dict(missing, {"k": 1}) == {"k": 1}

    corrupt = tmp_path / "corrupt.json"
    corrupt.write_text("{not-json")
    assert escalation_ladder._load_json_dict(corrupt, {"k": 2}) == {"k": 2}

    arr = tmp_path / "arr.json"
    arr.write_text("[1, 2, 3]")
    assert escalation_ladder._load_json_dict(arr, {"k": 3}) == {"k": 3}


def test_run_ladder_dry_run_and_apply_covers_all_branches(tmp_path: Path) -> None:
    state_dir = tmp_path / "STATE"
    diag_dir = tmp_path / "DIAGNOSTICS"
    queue = tmp_path / "SIGNALS" / "pending_human_review.jsonl"

    _seed_state(
        state_dir,
        effectiveness={
            "escalate": ["unverified_claims", "unverified_completion", "orphan_pattern"],
            "scores": {
                "unverified_claims": {"verdict": "regressed"},
                "unverified_completion": {"verdict": "improving"},
                "scope_misunderstanding": {"verdict": "regressed"},
            },
        },
        enforcement={
            "enabled": True,
            "overrides": {
                "unverified_claims": "block",
                "unverified_completion": "warn",
                "not_a_real_detector": "block",
            },
        },
        ace={
            "bullets": [
                {"pattern": "unverified_claims", "quality": 3, "section": "strategy"},
                {"pattern": "unverified_completion", "quality": 5, "section": "pitfall"},
                {"pattern": "scope_misunderstanding", "quality": 2, "section": "strategy"},
            ],
            "bullet_count": 3,
        },
    )

    dry_actions = escalation_ladder.run_ladder(
        apply=False,
        state_dir=state_dir,
        diagnostics_dir=diag_dir,
        review_queue=queue,
        today="2026-12-09",
    )
    assert any("unverified_claims: enforcement already block" in a for a in dry_actions)
    assert any("unverified_completion: enforcement warn -> block" in a for a in dry_actions)
    assert any("scope_misunderstanding: no deterministic Stop detector" in a for a in dry_actions)
    assert any("unverified_claims: ACE quality -> 5" in a for a in dry_actions)
    assert any("unverified_claims: queue human review (ladder top)" in a for a in dry_actions)
    assert any("scope_misunderstanding: queue human review (ladder top)" in a for a in dry_actions)
    assert not queue.exists()

    escalation_ladder.run_ladder(
        apply=True,
        state_dir=state_dir,
        diagnostics_dir=diag_dir,
        review_queue=queue,
        today="2026-12-09",
    )
    enc = json.loads((state_dir / "enforcement_config.json").read_text())
    assert "not_a_real_detector" not in enc["overrides"]
    assert enc["overrides"]["unverified_completion"] == "block"

    ace = json.loads((state_dir / "ace_playbook.json").read_text())
    by_pat = {b["pattern"]: b for b in ace["bullets"]}
    assert by_pat["unverified_claims"]["quality"] == 5
    assert by_pat["unverified_claims"]["section"] == "pitfall"
    assert by_pat["scope_misunderstanding"]["quality"] == 5

    queued = load_reviews(queue)
    assert sorted(r["pattern"] for r in queued) == ["scope_misunderstanding", "unverified_claims"]
    assert (diag_dir / "escalation_ladder_2026-12-09.md").exists()


def test_run_ladder_handles_empty_and_malformed_shapes_and_cli(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    state_dir = tmp_path / "STATE"
    diag_dir = tmp_path / "DIAGNOSTICS"
    queue = tmp_path / "SIGNALS" / "pending_human_review.jsonl"
    _seed_state(
        state_dir,
        effectiveness={"escalate": [], "scores": "not-a-dict"},
        enforcement={"enabled": True, "overrides": "not-a-dict"},
        ace={"bullets": "not-a-list"},
    )
    actions = escalation_ladder.run_ladder(
        apply=True,
        state_dir=state_dir,
        diagnostics_dir=diag_dir,
        review_queue=queue,
        today="2026-12-09",
    )
    assert actions == []
    assert not queue.exists()

    monkeypatch.setattr(escalation_ladder, "STATE", state_dir)
    monkeypatch.setattr(escalation_ladder, "DIAGNOSTICS", diag_dir)
    monkeypatch.setattr(escalation_ladder, "REVIEW_QUEUE", queue)
    assert escalation_ladder.main([]) == 0
    assert "no targets" in capsys.readouterr().out
