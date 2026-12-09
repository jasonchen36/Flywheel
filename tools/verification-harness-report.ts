#!/usr/bin/env bun
/**
 * verification-harness-report.ts — Summarize verification telemetry from
 * VerificationGate (Stop) and CommitVerificationGate (PreToolUse git commit).
 *
 * Usage:
 *   bun tools/verification-harness-report.ts [--days 14]
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const HARNESS_DIR = process.env.HARNESS_HOME || process.env.PAI_DIR || join(homedir(), ".claude");
const OBS_DIR = join(HARNESS_DIR, "MEMORY", "OBSERVABILITY");
const VERIF_LOG = join(OBS_DIR, "verification-gate.jsonl");
const COMMIT_LOG = join(OBS_DIR, "commit-verification-gate.jsonl");

function parseDaysArg(argv: string[]): number {
  const idx = argv.indexOf("--days");
  if (idx !== -1 && argv[idx + 1]) {
    const n = Number(argv[idx + 1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 14;
}

function readJsonl(path: string, cutoffMs: number): Record<string, any>[] {
  if (!existsSync(path)) return [];
  const rows: Record<string, any>[] = [];
  for (const line of readFileSync(path, "utf-8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      const ts = obj.ts ? Date.parse(obj.ts) : NaN;
      if (Number.isFinite(ts) && ts < cutoffMs) continue;
      rows.push(obj);
    } catch {}
  }
  return rows;
}

function countBy(rows: Record<string, any>[], key: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) {
    const v = String(r[key] ?? "unknown");
    out[v] = (out[v] ?? 0) + 1;
  }
  return out;
}

const days = parseDaysArg(process.argv.slice(2));
const cutoff = Date.now() - days * 86400 * 1000;

const verifRows = readJsonl(VERIF_LOG, cutoff);
const commitRows = readJsonl(COMMIT_LOG, cutoff);

console.log(`=== Verification Harness Report (last ${days}d) ===\n`);

console.log(`1. VerificationGate (${VERIF_LOG})`);
console.log(`   Total events: ${verifRows.length}`);
for (const [k, v] of Object.entries(countBy(verifRows, "decision")).sort((a, b) => b[1] - a[1])) {
  console.log(`   - ${k}: ${v}`);
}

console.log(`\n2. CommitVerificationGate (${COMMIT_LOG})`);
console.log(`   Total commits observed: ${commitRows.length}`);
for (const [k, v] of Object.entries(countBy(commitRows, "decision")).sort((a, b) => b[1] - a[1])) {
  console.log(`   - ${k}: ${v}`);
}
console.log("   Verification stamps:");
for (const [k, v] of Object.entries(countBy(commitRows, "verified_stamp")).sort((a, b) => b[1] - a[1])) {
  console.log(`   - ${k}: ${v}`);
}

const findingCounts: Record<string, number> = {};
for (const r of commitRows) {
  if (Array.isArray(r.findings)) {
    for (const f of r.findings) {
      const code = String(f?.code ?? "unknown");
      findingCounts[code] = (findingCounts[code] ?? 0) + 1;
    }
  }
}
if (Object.keys(findingCounts).length > 0) {
  console.log("   Finding breakdown:");
  for (const [k, v] of Object.entries(findingCounts).sort((a, b) => b[1] - a[1])) {
    console.log(`   - ${k}: ${v}`);
  }
}

const unverifiedCount = commitRows.filter((r) => r.verified_stamp === "none").length;
console.log("\nPromotion readiness:");
console.log(
  `   - CommitVerificationGate: ${
    commitRows.length >= 10
      ? "ready to review observe corpus for enforce mode"
      : `collect ${10 - commitRows.length} more commit(s) in observe mode before setting COMMIT_VERIFY_MODE=enforce`
  } (unverified="none": ${unverifiedCount})`,
);
