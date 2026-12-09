#!/usr/bin/env python3
"""Escalation ladder for regressed patterns.

Ladder:
  1. Lesson exists
  2. ACE bullet quality boost (quality -> 5, section -> pitfall)
  3. Enforcement warn -> block (for patterns backed by an EnforcementGate detector)
  4. Skill autofix candidate (handled by skill_autofix when skill-concentrated)
  5. Human review queue (stop generating auto-lessons once at ladder top)

Usage:
  python3 escalation_ladder.py
  python3 escalation_ladder.py --apply
"""

from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from harness_config import KNOWN_ENFORCEMENT_OVERRIDES
from harness_paths import DIAGNOSTICS, SIGNALS, STATE
from review_store import enqueue_pending
from state_io import atomic_write_text

REVIEW_QUEUE = SIGNALS / "pending_human_review.jsonl"


def _load_json_dict(path: Path, default: dict[str, Any]) -> dict[str, Any]:
    if not path.exists():
        return dict(default)
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else dict(default)
    except (OSError, json.JSONDecodeError):
        return dict(default)


def run_ladder(
    *,
    apply: bool = False,
    state_dir: Path | None = None,
    diagnostics_dir: Path | None = None,
    review_queue: Path | None = None,
    today: str | None = None,
) -> list[str]:
    """Evaluate regressed/escalated patterns and optionally apply ladder promotions."""
    st = state_dir or STATE
    diag = diagnostics_dir or DIAGNOSTICS
    queue_path = review_queue or REVIEW_QUEUE
    date_str = today or datetime.now(timezone.utc).strftime("%Y-%m-%d")

    eff = _load_json_dict(st / "effectiveness_scores.json", {"scores": {}, "escalate": []})
    escalate_raw = eff.get("escalate")
    escalate = [str(p) for p in escalate_raw if isinstance(p, str)] if isinstance(escalate_raw, list) else []
    scores_raw = eff.get("scores")
    scores: dict[str, Any] = scores_raw if isinstance(scores_raw, dict) else {}
    regressed = [
        str(k)
        for k, v in scores.items()
        if isinstance(v, dict) and v.get("verdict") == "regressed"
    ]
    targets = sorted(set(escalate) | set(regressed))

    enc_path = st / "enforcement_config.json"
    enc = _load_json_dict(enc_path, {"enabled": True, "overrides": {}})
    overrides_raw = enc.get("overrides")
    overrides: dict[str, Any] = overrides_raw if isinstance(overrides_raw, dict) else {}
    enc["overrides"] = overrides

    ace_path = st / "ace_playbook.json"
    ace = _load_json_dict(ace_path, {"bullets": [], "bullet_count": 0})
    bullets_raw = ace.get("bullets")
    bullets: list[Any] = bullets_raw if isinstance(bullets_raw, list) else []

    # Prune non-detector overrides so enforcement_config.json stays schema-valid.
    for stale_k in [k for k in list(overrides) if k not in KNOWN_ENFORCEMENT_OVERRIDES]:
        overrides.pop(stale_k, None)

    actions: list[str] = []
    pending_reviews: list[dict[str, Any]] = []

    for pat in targets:
        if pat in KNOWN_ENFORCEMENT_OVERRIDES:
            prev = str(overrides.get(pat, "warn"))
            if prev != "block":
                actions.append(f"{pat}: enforcement {prev} -> block")
                if apply:
                    overrides[pat] = "block"
            else:
                actions.append(f"{pat}: enforcement already block")
        else:
            actions.append(f"{pat}: no deterministic Stop detector (ACE + skill/human layer only)")

        for bullet in bullets:
            if isinstance(bullet, dict) and bullet.get("pattern") == pat:
                if int(bullet.get("quality") or 0) < 5:
                    actions.append(f"{pat}: ACE quality -> 5")
                    if apply:
                        bullet["quality"] = 5
                        bullet["section"] = "pitfall"
                break

        verdict = scores.get(pat, {}).get("verdict") if isinstance(scores.get(pat), dict) else None
        at_top = overrides.get(pat) == "block" or pat not in KNOWN_ENFORCEMENT_OVERRIDES
        if verdict == "regressed" and at_top:
            actions.append(f"{pat}: queue human review (ladder top)")
            if apply:
                pending_reviews.append(
                    {
                        "pattern": pat,
                        "detected_at": date_str,
                        "delta": None,
                        "after_n": 0,
                        "status": "pending",
                        "source": "escalation_ladder",
                        "note": "Regressed under block mode; human should revise lesson/ACE instead of auto-generating more lessons.",
                    }
                )

    if apply:
        atomic_write_text(enc_path, json.dumps(enc, indent=2) + "\n")
        atomic_write_text(ace_path, json.dumps(ace, indent=2) + "\n")
        if pending_reviews:
            enqueue_pending(queue_path, pending_reviews)

    diag.mkdir(parents=True, exist_ok=True)
    report_body = (
        f"# Escalation ladder {date_str}\n\n"
        + ("\n".join(f"- {a}" for a in actions) if actions else "- no targets")
        + "\n"
    )
    atomic_write_text(diag / f"escalation_ladder_{date_str}.md", report_body)
    return actions


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Escalate regressed Flywheel patterns.")
    ap.add_argument("--apply", action="store_true", help="Persist promotions and review queue entries.")
    args = ap.parse_args(argv)
    actions = run_ladder(apply=args.apply)
    print("\n".join(actions) or "no targets")
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
