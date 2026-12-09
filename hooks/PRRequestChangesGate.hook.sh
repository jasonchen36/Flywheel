#!/usr/bin/env bash
# PreToolUse hook: blocks submitting a GitHub PR review with REQUEST_CHANGES
# unless EVERY targeted PR already has >= 1 active approval.
# When active approvals == 0, denies ONLY the REQUEST_CHANGES tool call so the
# agent can immediately submit COMMENT instead.
#
# Fast-exits in pure bash before spawning jq/python3/gh on unrelated commands.
# Fails open on GitHub API/network errors so work is never wedged by outages.

set -euo pipefail

INPUT=$(cat)

if [[ "$INPUT" != *"--request-changes"* && "$INPUT" != *"REQUEST_CHANGES"* && "$INPUT" != *"-r "* && "$INPUT" != *"/reviews"* ]]; then
  exit 0
fi

CMD=$(printf '%s' "$INPUT" | jq -r '.tool_input.command // .toolInput.command // empty' 2>/dev/null || true)
[[ -z "$CMD" ]] && exit 0

TARGETS=()
while IFS= read -r target; do
  [[ -n "$target" ]] && TARGETS+=("$target")
done < <(PR_RC_CMD="$CMD" python3 - <<'PY'
import os
import re
import shlex
import subprocess

cmd = os.environ.get("PR_RC_CMD", "")
targets = []
cwd_repo = None

def get_cwd_repo():
    global cwd_repo
    if cwd_repo is None:
        try:
            cwd_repo = subprocess.check_output(
                ["gh", "repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=5,
            ).strip()
        except Exception:
            cwd_repo = ""
    return cwd_repo

def split_segments(raw):
    try:
        lex = shlex.shlex(raw, posix=True, punctuation_chars=";&|\n")
        lex.whitespace_split = True
        tokens = list(lex)
    except ValueError:
        tokens = raw.split()
    segments, cur = [], []
    for tok in tokens:
        if tok in (";", "&&", "||", "|", "&", "\n"):
            if cur:
                segments.append(cur)
                cur = []
        else:
            cur.append(tok)
    if cur:
        segments.append(cur)
    return segments

VALUE_FLAGS = {"--repo", "-R", "--body", "-b", "--body-file", "-F"}
ENV_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=.*")

for seg in split_segments(cmd):
    i = 0
    while i < len(seg) and ENV_RE.match(seg[i]):
        i += 1
    if i < len(seg) and os.path.basename(seg[i]) == "rtk":
        i += 1
    if i + 2 >= len(seg):
        continue
    if os.path.basename(seg[i]) not in ("gh", "gh-axi") or seg[i + 1] != "pr" or seg[i + 2] != "review":
        continue

    args = seg[i + 3:]
    has_rc = False
    repo = ""
    pr_num = ""
    j = 0
    while j < len(args):
        tok = args[j]
        if tok in ("--request-changes", "-r"):
            has_rc = True
        elif tok in ("--repo", "-R") and j + 1 < len(args):
            repo = args[j + 1]
            j += 1
        elif tok.startswith("--repo="):
            repo = tok.split("=", 1)[1]
        elif tok.startswith("-R") and len(tok) > 2:
            repo = tok[2:]
        elif tok in VALUE_FLAGS and j + 1 < len(args):
            j += 1
        elif not tok.startswith("-") and tok.isdigit() and not pr_num:
            pr_num = tok
        j += 1

    if has_rc and pr_num:
        if not repo:
            repo = get_cwd_repo()
        if repo:
            targets.append(f"{repo}#{pr_num}")

review_urls = sorted(set(re.findall(r"repos/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pulls/([0-9]+)/reviews", cmd)))
if review_urls:
    norm_cmd = re.sub(r'[\\"\']', "", cmd)
    has_api_rc = bool(re.search(r"event\s*[:=]\s*REQUEST_CHANGES", norm_cmd))
    if not has_api_rc:
        m = re.search(r"(?:--input|-d|--data|--data-binary)[\s=]+@?([^\s\"']+)", cmd)
        if m and m.group(1) != "-" and os.path.isfile(m.group(1)):
            try:
                body = open(m.group(1), errors="ignore").read()
                if re.search(r"event\s*[:=]\s*REQUEST_CHANGES", re.sub(r'[\\"\']', "", body)):
                    has_api_rc = True
            except OSError:
                pass
    if has_api_rc:
        for repo, pr_num in review_urls:
            targets.append(f"{repo}#{pr_num}")

for t in dict.fromkeys(targets):
    print(t)
PY
)

[[ "${#TARGETS[@]}" -eq 0 ]] && exit 0

check_target_approvals() {
  local repo="$1"
  local pr_number="$2"

  if [[ "${ALLOW_PR_RC_GATE_MOCK:-0}" == "1" && -n "${PR_RC_GATE_MOCK_APPROVALS:-}" ]]; then
    printf '%s' "$PR_RC_GATE_MOCK_APPROVALS"
    return 0
  fi

  local reviews_json
  reviews_json=$(gh api "/repos/${repo}/pulls/${pr_number}/reviews?per_page=100" 2>/dev/null || true)
  [[ -z "$reviews_json" ]] && return 0

  printf '%s' "$reviews_json" | jq -r '
    [ .[]
      | select(.user.login != null and (.state == "APPROVED" or .state == "CHANGES_REQUESTED" or .state == "DISMISSED"))
    ]
    | group_by(.user.login)
    | map(last | select(.state == "APPROVED"))
    | length
  ' 2>/dev/null || true
}

for target in "${TARGETS[@]}"; do
  REPO="${target%%#*}"
  PR_NUMBER="${target##*#}"
  [[ -z "$REPO" || -z "$PR_NUMBER" ]] && continue

  ACTIVE_APPROVALS=$(check_target_approvals "$REPO" "$PR_NUMBER")
  [[ -z "$ACTIVE_APPROVALS" ]] && continue

  if [[ "$ACTIVE_APPROVALS" -lt 1 ]]; then
    MSG="BLOCKED by PRRequestChangesGate: ${REPO}#${PR_NUMBER} currently has 0 active approvals. Per harness policy, only block with REQUEST_CHANGES when a PR already has >= 1 active approval AND has a serious issue; otherwise submit your review as COMMENT (--comment or event=COMMENT)."
    jq -nc --arg msg "$MSG" '{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": $msg}, "decision": "deny", "reason": $msg}'
    exit 2
  fi
done

exit 0
