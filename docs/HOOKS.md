# Hooks

| Hook | Event | Role |
|---|---|---|
| `RatingCapture.hook.ts` | UserPromptSubmit | `ratings.jsonl` + skill/agent tags |
| `FailurePatternReminder.hook.ts` | UserPromptSubmit | ACE bullets, chronic-failure checklist, graph preflight (turn-cadence gated) |
| `CommitVerificationGate.hook.ts` | PreToolUse Bash (`git commit`) | Verification stamping (`observe\|enforce\|off`), rule-tampering guard, test-gaming/flaky-sleep blocker, 2-block session circuit breaker |
| `SlopEscapeHatchGuard.hook.ts` | PreToolUse Write/Edit/MultiEdit | Block newly added blanket linter/type suppressions and unticketed deferred-work comments in source files |
| `PRRequestChangesGate.hook.sh` | PreToolUse Bash (`pr review`) | Block `REQUEST_CHANGES` unless targeted PR already has `>= 1` active approval; route to `COMMENT` instead |
| `LoopDetector.hook.ts` | PostToolUse & PostToolUseFailure | Detect repeated tool loops, oscillation (`a-b-a-b`), tool failure hammering, and serial single-file read chains |
| `VerificationReminder.hook.ts` | PostToolUse Write/Edit | Enforce live test verification before completion |
| `PRDescriptionReminder.hook.ts` | PostToolUse Bash (`git push`) | Remind agent to update GitHub PR body after push |
| `NoMistakesGate.hook.sh` | PreToolUse Bash (`git push`) | Block direct feature pushes without `/no-mistakes` validation |
| `PRApprovalRateLimit.hook.sh` | PreToolUse Bash (`pr review`) | Rate-limit consecutive PR approvals (10s threshold) |
| `WorkflowGuard.hook.sh` | PreToolUse Write/Edit | Linter for CI workflow notification channels and deploy dormancy |
| `EnforcementGate.hook.ts` | Stop | Deterministic block/warn completion & claim checks (Claude Code + Grok Build transcripts, draft-approval exemption, `stop_hook_active` guard) |
| `SecurityValidator.hook.ts` | PreToolUse Bash/Edit/Write | Blast-radius patterns |
| `EpistemicRules.hook.ts` | UserPromptSubmit | Confidence tags |
| `LastResponseCache.hook.ts` | (pair with rating) | Last assistant text for ratings |

## Telemetry & Diagnostics

- `tools/verification-harness-report.ts`: summarizes `CommitVerificationGate` and `VerificationGate` JSONL telemetry (`bun tools/verification-harness-report.ts --days 14`).

## Pi

| Extension | Role |
|---|---|
| `pai-learning-harness.ts` | ACE + ratings + skill attribution |
| `pai-enforcement-gate.ts` | agent_end follow-up on block |

Pi SessionEnd: run the same `harness-session-end.sh` via your Claude-compat bridge or a pi shutdown hook.
