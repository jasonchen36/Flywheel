#!/usr/bin/env bun
/**
 * SlopEscapeHatchGuard.hook.ts — PreToolUse Write/Edit/MultiEdit guard.
 *
 * Blocks newly added suppression escape hatches and unticketed deferred-work
 * comments in non-test source files so agents fix the root cause instead of
 * silencing linters or leaving workaround comments.
 *
 * FAIL-OPEN on parse/internal errors. Kill switch: SLOPGUARD_OFF=1.
 */

import { readFileSync } from "node:fs";

interface EditEntry {
  old_string?: string;
  new_string?: string;
}

interface HookInput {
  tool_name?: string;
  tool_input?: {
    file_path?: string;
    target_file?: string;
    path?: string;
    content?: string;
    old_string?: string;
    new_string?: string;
    edits?: EditEntry[];
  };
}

const SOURCE_EXT_RE = /\.(go|py|ts|tsx|js|jsx|rs|java|sql|sqlx|tf|sh)$/i;
const EXEMPT_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|fixtures?|mocks?|testdata|docs?|skills?|hooks|\.claude\/hooks|\.claude\/skills)\/|(?:^|\/)test_[^/]+$|_(?:test|spec)\.[^.]+$|\.(?:test|spec)\.[^.]+$|\.pb(?:\.grpc)?\.go$/i;

interface Rule {
  name: string;
  pattern: RegExp;
  message: string;
}

const RULES: readonly Rule[] = [
  {
    name: "unticketed-todo",
    pattern: /(?:\/\/|#|\/\*|--)\s*(?:TODO|FIXME|HACK|XXX)\b(?!\s*[\(\[]?[A-Z]{2,10}-\d+)/,
    message:
      "Unticketed deferred-work comment blocked. Fix the underlying issue now or tag it with an owning ticket (e.g. TICKET-123).",
  },
  {
    name: "blanket-nolint",
    pattern: new RegExp("\\/\\/\\s*no" + "lint\\b(?![:][a-zA-Z0-9_,.-]+)"),
    message:
      "Blanket Go nolint suppression blocked. Fix the underlying lint issue instead of suppressing all linters.",
  },
  {
    name: "blanket-type-ignore",
    pattern: new RegExp("#\\s*type:\\s*ig" + "nore\\b(?!\\[[^\\]]+\\])"),
    message:
      "Blanket Python type-ignore comment blocked. Fix the type mismatch or narrow with an explicit error code at an untyped boundary.",
  },
  {
    name: "blanket-noqa",
    pattern: new RegExp("#\\s*no" + "qa\\b(?!:\\s*[A-Z]+\\d+)"),
    message:
      "Blanket Python noqa suppression blocked. Fix the underlying lint violation instead of suppressing all checks.",
  },
  {
    name: "ts-ignore",
    pattern: new RegExp("\\/\\/\\s*@ts-(?:ig" + "nore|no" + "check)\\b"),
    message:
      "TypeScript compiler suppression directive blocked. Fix the real TypeScript type contract rather than silencing the compiler.",
  },
  {
    name: "blanket-eslint-disable",
    pattern: new RegExp("(?:\\/\\/|\\/\\*)\\s*eslint-dis" + "able(?:-next-line|-line)?\\s*(?:\\*\\/\\s*)?$"),
    message:
      "Blanket eslint suppression blocked. Fix the underlying issue instead of disabling lint rules without a scoped rule and reason.",
  },
];

function targetPath(ti: HookInput["tool_input"]): string {
  return String(ti?.file_path ?? ti?.target_file ?? ti?.path ?? "");
}

function addedLines(oldText: string | undefined, newText: string | undefined): string[] {
  if (!newText) return [];
  const next = newText.split(/\r?\n/);
  if (!oldText) return next;
  const oldCounts = new Map<string, number>();
  for (const line of oldText.split(/\r?\n/)) {
    oldCounts.set(line, (oldCounts.get(line) ?? 0) + 1);
  }
  const added: string[] = [];
  for (const line of next) {
    const c = oldCounts.get(line) ?? 0;
    if (c > 0) {
      oldCounts.set(line, c - 1);
    } else {
      added.push(line);
    }
  }
  return added;
}

export function extractAddedLines(input: HookInput): string[] {
  const ti = input.tool_input;
  if (!ti) return [];
  if (typeof ti.content === "string") {
    return ti.content.split(/\r?\n/);
  }
  if (typeof ti.new_string === "string") {
    return addedLines(ti.old_string, ti.new_string);
  }
  if (Array.isArray(ti.edits)) {
    const out: string[] = [];
    for (const e of ti.edits) {
      out.push(...addedLines(e?.old_string, e?.new_string));
    }
    return out;
  }
  return [];
}

export function check(input: HookInput): { block: true; message: string } | null {
  try {
    if (process.env.SLOPGUARD_OFF === "1") return null;

    const path = targetPath(input?.tool_input);
    if (!path || !SOURCE_EXT_RE.test(path) || EXEMPT_PATH_RE.test(path)) {
      return null;
    }

    const lines = extractAddedLines(input);
    for (const line of lines) {
      for (const rule of RULES) {
        if (rule.pattern.test(line)) {
          return {
            block: true,
            message: `[SlopEscapeHatchGuard/${rule.name}] ${rule.message}\nFile: ${path}\nLine: ${line.trim()}\n(Override only if strictly necessary via SLOPGUARD_OFF=1.)\n`,
          };
        }
      }
    }
    return null;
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
