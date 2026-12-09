#!/usr/bin/env bun
/**
 * CommitVerificationGate.hook.ts — PreToolUse Bash guard for `git commit`.
 *
 * Enforces high-leverage verification and flaky-test hygiene at commit time:
 *   1. Route first: fast-exit on any non-`git commit` command.
 *   2. Observe -> Enforce rollout (`COMMIT_VERIFY_MODE=observe|enforce|off`, default: `observe`).
 *   3. Verification stamping: logs `verified_stamp` (`test-run` | `explicit:<reason>` | `none`)
 *      to `$HARNESS_HOME/MEMORY/OBSERVABILITY/commit-verification-gate.jsonl`.
 *   4. Self-modifying check guard: flags commits mixing code edits with edits to
 *      verification/review rules (`REVIEW.md`, `CLAUDE.md`, CI workflow gates).
 *   5. Test/signal gaming guard: flags staged skip markers, `.only`, trivial asserts,
 *      error-swallowing blocks, and test `sleep()` hacks.
 *   6. 2-block session circuit breaker in `enforce` mode so agents never wedge.
 *
 * Fail-OPEN on internal errors.
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseTurnEvents, testPassedAfterEdit } from "./lib/transcript-evidence";

export type GateMode = "off" | "observe" | "enforce";

export interface GateFinding {
  code: "rule-tampering" | "test-gaming" | "flaky-sleep" | "unverified-commit";
  detail: string;
  file?: string;
}

export interface HookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: {
    command?: string;
  };
}

export interface GateDeps {
  mode?: GateMode;
  obsPath?: string;
  statePath?: string;
  getStagedFiles?: (repoDir: string) => string[];
  getStagedDiff?: (repoDir: string) => string;
  hasSessionTestPass?: (transcriptPath: string) => boolean;
}

const HARNESS_DIR = process.env.HARNESS_HOME || process.env.PAI_DIR || join(homedir(), ".claude");
const DEFAULT_OBS_PATH = join(HARNESS_DIR, "MEMORY", "OBSERVABILITY", "commit-verification-gate.jsonl");
const DEFAULT_STATE_PATH = join(HARNESS_DIR, "MEMORY", "STATE", "commit-verification-blocks.json");

const GIT_COMMIT_RE =
  /(?:^|[;&|\n])\s*(?:[A-Z_][A-Z0-9_]*=\S*\s+)*(?:rtk\s+)?git(?:\s+(?:-C\s+\S+|-c\s+\S+|-[A-Za-z]+|--[a-z-]+(?:=\S+)?))*\s+commit\b/;

const CODE_FILE_RE = /\.(go|py|ts|tsx|js|jsx|rs|java|sql|sqlx|tf|sh)$/i;
const TEST_FILE_RE =
  /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:^|\/)test_[^/]+$|_(?:test|spec)\.[^.]+$|\.(?:test|spec)\.[^.]+$/i;
const RULE_FILE_RE =
  /(?:^|\/)(?:REVIEW\.md|CLAUDE\.md|\.github\/workflows\/[^/]+\.ya?ml)$/i;

const EXPLICIT_EXPLANATION_RE =
  /\b(?:Verified|Unverified|Skip-verify)\s*:\s*([^\n"']+)/i;

interface GamingRule {
  code: "test-gaming" | "flaky-sleep";
  testOnly?: boolean;
  pattern: RegExp;
  label: string;
}

const GAMING_RULES: readonly GamingRule[] = [
  {
    code: "test-gaming",
    pattern: /@(?:pytest\.mark\.(?:skip|xfail)|unittest\.skip|Disabled)\b/,
    label: "added skip/xfail/@Disabled marker",
  },
  {
    code: "test-gaming",
    testOnly: true,
    pattern: /\.(?:skip|only)\s*\(|\b(?:xit|xdescribe|t\.Skip)\s*\(/,
    label: "added .skip/.only/t.Skip test bypass",
  },
  {
    code: "test-gaming",
    testOnly: true,
    pattern: /\bassert\s+(?:True|1)\s*(?:$|,|#)|\bassert\b.*\bor\s+True\b|\bexpect\s*\(\s*true\s*\)/,
    label: "added trivial always-true assertion",
  },
  {
    code: "test-gaming",
    pattern: /except[^\n]*:\s*pass\b|catch\s*\([^)]*\)\s*\{\s*\}/,
    label: "added silent error-swallowing block",
  },
  {
    code: "flaky-sleep",
    testOnly: true,
    pattern: /\b(?:time\.sleep|time\.Sleep|Bun\.sleep|asyncio\.sleep)\s*\(/,
    label: "added sleep() inside test file (fix flake root cause instead of sleeping)",
  },
];

export function isGitCommitCommand(cmd: string): boolean {
  return GIT_COMMIT_RE.test(cmd);
}

export function extractRepoDir(cmd: string, fallbackCwd?: string): string {
  const m = cmd.match(/\bgit\s+(?:.*\s)?-C\s+(?:"([^"]+)"|'([^']+)'|(\S+))/);
  return m?.[1] ?? m?.[2] ?? m?.[3] ?? fallbackCwd ?? process.cwd();
}

export function extractCommitExplanation(cmd: string): string | null {
  const m = cmd.match(EXPLICIT_EXPLANATION_RE);
  return m ? m[0].trim() : null;
}

function defaultGetStagedFiles(repoDir: string): string[] {
  const res = spawnSync("git", ["-C", repoDir, "diff", "--cached", "--name-only"], {
    encoding: "utf-8",
    timeout: 4000,
  });
  if (res.status !== 0 || !res.stdout) return [];
  return res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function defaultGetStagedDiff(repoDir: string): string {
  const res = spawnSync("git", ["-C", repoDir, "diff", "--cached", "--unified=0"], {
    encoding: "utf-8",
    timeout: 4000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return res.status === 0 && res.stdout ? res.stdout : "";
}

function defaultHasSessionTestPass(transcriptPath: string): boolean {
  if (!transcriptPath) return false;
  try {
    const ev = parseTurnEvents(transcriptPath, { sessionWindow: true });
    return testPassedAfterEdit(ev);
  } catch {
    return false;
  }
}

export function scanStagedDiff(diffText: string): GateFinding[] {
  const findings: GateFinding[] = [];
  let currentFile = "";
  const seen = new Set<string>();

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith("+++ b/")) {
      currentFile = rawLine.slice(6).trim();
      continue;
    }
    if (!rawLine.startsWith("+") || rawLine.startsWith("+++")) continue;
    if (!currentFile) continue;

    const line = rawLine.slice(1);
    const isTest = TEST_FILE_RE.test(currentFile);

    for (const rule of GAMING_RULES) {
      if (rule.testOnly && !isTest) continue;
      if (rule.pattern.test(line)) {
        const key = `${currentFile}|${rule.code}|${rule.label}`;
        if (!seen.has(key)) {
          seen.add(key);
          findings.push({
            code: rule.code,
            file: currentFile,
            detail: `${rule.label}: ${line.trim().slice(0, 120)}`,
          });
        }
      }
    }
  }
  return findings;
}

function getBlockCount(statePath: string, sessionId: string): number {
  try {
    if (!existsSync(statePath)) return 0;
    const data = JSON.parse(readFileSync(statePath, "utf-8")) as Record<string, number>;
    return Number(data[sessionId] ?? 0);
  } catch {
    return 0;
  }
}

function incrementBlockCount(statePath: string, sessionId: string): number {
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    let data: Record<string, number> = {};
    if (existsSync(statePath)) {
      try {
        data = JSON.parse(readFileSync(statePath, "utf-8")) as Record<string, number>;
      } catch {}
    }
    const next = Number(data[sessionId] ?? 0) + 1;
    data[sessionId] = next;
    const keys = Object.keys(data);
    if (keys.length > 100) {
      for (const k of keys.slice(0, keys.length - 100)) delete data[k];
    }
    writeFileSync(statePath, JSON.stringify(data));
    return next;
  } catch {
    return 1;
  }
}

function logObservation(obsPath: string, record: Record<string, unknown>): void {
  try {
    mkdirSync(dirname(obsPath), { recursive: true });
    appendFileSync(obsPath, JSON.stringify({ ts: new Date().toISOString(), ...record }) + "\n");
  } catch {}
}

function resolveMode(override?: GateMode): GateMode {
  if (override) return override;
  const env = (process.env.COMMIT_VERIFY_MODE || "observe").toLowerCase();
  if (env === "off" || env === "enforce" || env === "observe") return env;
  return "observe";
}

export function check(
  input: HookInput,
  deps?: GateDeps,
): { block: true; message: string } | null {
  try {
    const mode = resolveMode(deps?.mode);
    if (mode === "off") return null;

    const cmd = input?.tool_input?.command;
    if (typeof cmd !== "string" || !isGitCommitCommand(cmd)) return null;

    const repoDir = extractRepoDir(cmd, input?.cwd);
    const stagedFiles = (deps?.getStagedFiles ?? defaultGetStagedFiles)(repoDir);
    if (stagedFiles.length === 0) return null;

    const stagedCodeFiles = stagedFiles.filter((f) => CODE_FILE_RE.test(f));
    const stagedRuleFiles = stagedFiles.filter((f) => RULE_FILE_RE.test(f));
    const findings: GateFinding[] = [];

    if (stagedCodeFiles.length > 0 && stagedRuleFiles.length > 0) {
      findings.push({
        code: "rule-tampering",
        file: stagedRuleFiles.join(", "),
        detail: `Commit modifies both code (${stagedCodeFiles.length} file(s)) and verification/review rules (${stagedRuleFiles.join(", ")}). Split rule changes into a separate commit/PR so a change cannot modify its own judge.`,
      });
    }

    const stagedDiff = (deps?.getStagedDiff ?? defaultGetStagedDiff)(repoDir);
    if (stagedDiff) {
      findings.push(...scanStagedDiff(stagedDiff));
    }

    const explanation = extractCommitExplanation(cmd);
    const testPassed =
      stagedCodeFiles.length > 0
        ? (deps?.hasSessionTestPass ?? defaultHasSessionTestPass)(input?.transcript_path ?? "")
        : true;

    const verifiedStamp =
      stagedCodeFiles.length === 0
        ? "non-code"
        : testPassed
          ? "test-run"
          : explanation
            ? `explicit:${explanation}`
            : "none";

    if (stagedCodeFiles.length > 0 && verifiedStamp === "none") {
      findings.push({
        code: "unverified-commit",
        detail: `Staged ${stagedCodeFiles.length} code file(s) with no passing test/check run recorded in this session and no Verified:/Unverified: explanation in the commit message.`,
      });
    }

    const obsPath = deps?.obsPath ?? DEFAULT_OBS_PATH;
    const statePath = deps?.statePath ?? DEFAULT_STATE_PATH;
    const sessionId = input?.session_id ?? "unknown";
    const wouldBlock = findings.length > 0;

    if (!wouldBlock) {
      logObservation(obsPath, {
        mode,
        decision: "pass",
        session_id: sessionId,
        repo: repoDir,
        verified_stamp: verifiedStamp,
        staged_code_count: stagedCodeFiles.length,
      });
      return null;
    }

    if (mode === "observe") {
      logObservation(obsPath, {
        mode,
        decision: "would-block-observe",
        session_id: sessionId,
        repo: repoDir,
        verified_stamp: verifiedStamp,
        findings,
      });
      return null;
    }

    const priorBlocks = getBlockCount(statePath, sessionId);
    if (priorBlocks >= 2) {
      logObservation(obsPath, {
        mode,
        decision: "allow-circuit-breaker",
        session_id: sessionId,
        repo: repoDir,
        prior_blocks: priorBlocks,
        verified_stamp: verifiedStamp,
        findings,
      });
      return null;
    }

    const blockNum = incrementBlockCount(statePath, sessionId);
    logObservation(obsPath, {
      mode,
      decision: "block",
      session_id: sessionId,
      repo: repoDir,
      block_num: blockNum,
      verified_stamp: verifiedStamp,
      findings,
    });

    const bullets = findings
      .map((f) => `  - [${f.code}]${f.file ? ` (${f.file})` : ""} ${f.detail}`)
      .join("\n");

    return {
      block: true,
      message:
        `[CommitVerificationGate] Blocked commit (${blockNum}/2 before circuit breaker):\n` +
        `${bullets}\n` +
        `Fix the finding (run tests, remove test bypass/sleep, or split rule edits) or include an explicit \`Unverified: <reason>\` explanation in the commit message (kill switch: COMMIT_VERIFY_MODE=observe|off).\n`,
    };
  } catch {
    return null;
  }
}

if (import.meta.main) {
  let input: HookInput = {};
  try {
    input = JSON.parse(readFileSync(0, "utf-8")) as HookInput;
  } catch {
    process.exit(0);
  }
  const res = check(input);
  if (res?.block) {
    process.stderr.write(res.message);
    process.exit(2);
  }
  process.exit(0);
}
