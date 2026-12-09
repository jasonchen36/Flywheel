#!/usr/bin/env bun
/**
 * LoopDetector.hook.ts — PostToolUse & PostToolUseFailure loop / serial-read detector.
 *
 * Detects:
 *   - Exact identical tool calls repeated 3+ times without progress
 *   - Tool oscillation (a-b-a-b flip-flopping)
 *   - Tool hammering (5+ calls to one tool with >= 3 failures across PostToolUseFailure)
 *   - Serial read chains (4+ sequential single-file read/search LLM rounds)
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { createHash } from 'crypto';
import { paiPath } from './lib/paths';
import { getISOTimestamp } from './lib/time';

interface PostToolUseInput {
  session_id?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_response?: unknown;
  error?: unknown;
  hook_event_name?: string;
}
interface WindowEntry { sig: string; tool: string; failed: boolean; ts: string; }
interface LoopState { window: WindowEntry[]; alerted: string[]; seq: number; lastAlert: number; }
interface StatePaths { dir: string; file: string; }
interface Detection { episodeKey: string; message: string; }

const COOLDOWN = 4;
const READ_ONLY_TOOLS = new Set(['Read', 'read_file', 'Grep', 'grep', 'Glob', 'LS', 'list_dir']);
const SERIAL_GAP_MIN_MS = 3000;
const SERIAL_GAP_MAX_MS = 45000;

async function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    const timer = setTimeout(() => resolve(data), 2000);
    process.stdin.on('data', (chunk) => {
      data += chunk.toString();
      if (data.length > 10_000_000) {
        clearTimeout(timer);
        try { process.stdin.pause(); } catch {}
        resolve(data);
      }
    });
    process.stdin.on('end', () => { clearTimeout(timer); resolve(data); });
    process.stdin.on('error', () => { clearTimeout(timer); resolve(data); });
  });
}

function parseInput(raw: string): PostToolUseInput | null {
  if (!raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as PostToolUseInput) : null;
  } catch {
    return null;
  }
}

function sanitizeSessionId(sessionId: unknown): string {
  const raw = String(sessionId ?? '').trim();
  const safe = raw ? raw.replace(/[^A-Za-z0-9._-]/g, '_') : 'unknown';
  return safe || 'unknown';
}

function statePaths(sessionId: unknown): StatePaths {
  const dir = paiPath('MEMORY', 'STATE', 'loop-detector');
  const sessionFile = `${sanitizeSessionId(sessionId)}.json`;
  return { dir, file: paiPath('MEMORY', 'STATE', 'loop-detector', sessionFile) };
}

function isWindowEntry(item: unknown): item is WindowEntry {
  if (!item || typeof item !== 'object') return false;
  const entry = item as Record<string, unknown>;
  return typeof entry.sig === 'string' && typeof entry.tool === 'string'
    && typeof entry.failed === 'boolean' && typeof entry.ts === 'string';
}

function readState(file: string): LoopState {
  if (!existsSync(file)) return { window: [], alerted: [], seq: 0, lastAlert: 0 };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const window = Array.isArray(parsed?.window) ? parsed.window.filter(isWindowEntry) : [];
    const alerted = Array.isArray(parsed?.alerted)
      ? parsed.alerted.filter((item: unknown) => typeof item === 'string')
      : [];
    const seq = typeof parsed?.seq === 'number' ? parsed.seq : 0;
    const lastAlert = typeof parsed?.lastAlert === 'number' ? parsed.lastAlert : 0;
    return { window, alerted, seq, lastAlert };
  } catch {
    return { window: [], alerted: [], seq: 0, lastAlert: 0 };
  }
}

function persistState(paths: StatePaths, state: LoopState): void {
  mkdirSync(paths.dir, { recursive: true });
  writeFileSync(paths.file, JSON.stringify(state, null, 2));
}

function signatureFor(input: PostToolUseInput): string {
  const tool = input.tool_name || 'unknown';
  const body = JSON.stringify(input.tool_input ?? {});
  return `${tool}:${createHash('sha256').update(body).digest('hex')}`;
}

function summarizeInput(input: unknown): string {
  const compact = JSON.stringify(input ?? {}).replace(/\s+/g, ' ');
  return compact.length > 120 ? `${compact.slice(0, 117)}...` : compact;
}

function isFailure(input: PostToolUseInput): boolean {
  if (input.hook_event_name === 'PostToolUseFailure') return true;
  return String(input.error ?? '').trim().length > 0;
}

function pushToWindow(state: LoopState, input: PostToolUseInput, nowIso?: string): void {
  state.window.push({
    sig: signatureFor(input),
    tool: input.tool_name || 'unknown',
    failed: isFailure(input),
    ts: nowIso || getISOTimestamp(),
  });
  if (state.window.length > 20) state.window = state.window.slice(-20);
}

function detectSerialReadChain(state: LoopState): Detection | null {
  const recent = state.window.slice(-8);
  if (recent.length < 4) return null;
  let serialTurns = 0;
  let chainStartIdx = recent.length - 1;
  for (let i = recent.length - 1; i > 0; i -= 1) {
    const curr = recent[i];
    const prev = recent[i - 1];
    if (!READ_ONLY_TOOLS.has(curr.tool) || !READ_ONLY_TOOLS.has(prev.tool)) break;
    const gapMs = Date.parse(curr.ts) - Date.parse(prev.ts);
    if (!Number.isFinite(gapMs) || gapMs > SERIAL_GAP_MAX_MS) break;
    chainStartIdx = i - 1;
    if (gapMs >= SERIAL_GAP_MIN_MS) serialTurns += 1;
  }
  if (serialTurns < 3) return null;
  const bucket = Math.floor(state.seq / 6);
  return {
    episodeKey: `serial-reads:${bucket}:${recent[chainStartIdx].ts}`,
    message: `[SERIAL READ CHAIN] ${serialTurns + 1} sequential read/search LLM rounds detected (~6-12s model overhead per round). Batch all remaining independent Read/Grep/ListDir calls in ONE parallel tool turn.`,
  };
}

function detectExactRepeat(state: LoopState, input: PostToolUseInput): Detection | null {
  const sig = signatureFor(input);
  const matches = state.window.filter((entry) => entry.sig === sig);
  if (matches.length < 3) return null;
  const tool = input.tool_name || matches[matches.length - 1]?.tool || 'unknown';
  return {
    episodeKey: `exact:${sig}`,
    message: `[LOOP DETECTED] You've called ${tool} ${matches.length} times with the same input this session without progress. Last input: ${summarizeInput(input.tool_input)}.`,
  };
}

function detectOscillation(state: LoopState): Detection | null {
  if (state.window.length < 4) return null;
  const last = state.window.slice(-4);
  const a = last[0].sig;
  const b = last[1].sig;
  const alternating = a !== b && last.every((entry, index) => entry.sig === (index % 2 === 0 ? a : b));
  if (!alternating) return null;
  return {
    episodeKey: `osc:${a}|${b}`,
    message: `[LOOP DETECTED] You're flip-flopping between ${last[0].tool} and ${last[1].tool} (a-b-a-b) without progress.`,
  };
}

function detectHammering(state: LoopState): Detection | null {
  const byTool = new Map<string, WindowEntry[]>();
  for (const entry of state.window.slice(-8)) {
    byTool.set(entry.tool, [...(byTool.get(entry.tool) ?? []), entry]);
  }
  for (const [tool, entries] of byTool) {
    const failedCount = entries.filter((entry) => entry.failed).length;
    if (entries.length >= 5 && failedCount >= 3) {
      return {
        episodeKey: `hammer:${tool}`,
        message: `[LOOP DETECTED] You've hit ${tool} ${entries.length} times in quick succession and ${failedCount} failed.`,
      };
    }
  }
  return null;
}

function firstNewDetection(state: LoopState, input: PostToolUseInput): Detection | null {
  for (const detection of [
    detectOscillation(state),
    detectExactRepeat(state, input),
    detectHammering(state),
    detectSerialReadChain(state),
  ]) {
    if (detection && !state.alerted.includes(detection.episodeKey)) return detection;
  }
  return null;
}

function processInput(input: PostToolUseInput, paths: StatePaths, nowIso?: string): string | null {
  const state = readState(paths.file);
  pushToWindow(state, input, nowIso);
  state.seq += 1;
  let detection = firstNewDetection(state, input);
  if (detection && state.lastAlert > 0 && state.seq - state.lastAlert < COOLDOWN) detection = null;
  if (detection) {
    state.alerted.push(detection.episodeKey);
    state.lastAlert = state.seq;
  }
  persistState(paths, state);
  return detection?.message ?? null;
}

function emitAdditionalContext(message: string, eventName?: string): void {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: eventName || 'PostToolUse',
        additionalContext: message,
      },
    }) + '\n',
  );
}

function assertSelftest(condition: boolean, label: string): void {
  if (!condition) throw new Error(label);
}

function selftestPaths(name: string): StatePaths {
  const dir = join(process.env.TMPDIR || '/tmp', 'loop-detector-selftest');
  return { dir, file: join(dir, `${name}.json`) };
}

function runSelftest(): void {
  const session = `selftest-${Date.now()}`;
  const paths = selftestPaths(session);
  try {
    const repeated = { session_id: session, tool_name: 'Read', tool_input: { file: 'a.ts' } };
    const messages = [processInput(repeated, paths), processInput(repeated, paths), processInput(repeated, paths)];
    assertSelftest(messages.filter(Boolean).length === 1 && Boolean(messages[2]), 'identical third trigger');
    assertSelftest(processInput(repeated, paths) === null, 'identical second trigger silent');

    const varied = selftestPaths(`${session}-varied`);
    for (let index = 0; index < 5; index += 1) {
      const message = processInput({ session_id: varied.file, tool_name: `Tool${index}`, tool_input: { index } }, varied);
      assertSelftest(message === null, 'varied no trigger');
    }

    const osc = selftestPaths(`${session}-osc`);
    const oscMsgs = [
      processInput({ session_id: osc.file, tool_name: 'Read', tool_input: { f: 'a' } }, osc),
      processInput({ session_id: osc.file, tool_name: 'Edit', tool_input: { f: 'b' } }, osc),
      processInput({ session_id: osc.file, tool_name: 'Read', tool_input: { f: 'a' } }, osc),
      processInput({ session_id: osc.file, tool_name: 'Edit', tool_input: { f: 'b' } }, osc),
    ];
    assertSelftest(Boolean(oscMsgs[3]) && oscMsgs.filter(Boolean).length === 1, 'oscillation fires at a-b-a-b');

    const ham = selftestPaths(`${session}-ham`);
    const hamMsgs = [0, 1, 2, 3, 4].map((index) =>
      processInput(
        {
          session_id: ham.file,
          tool_name: 'Bash',
          tool_input: { index },
          ...(index < 3 ? { hook_event_name: 'PostToolUseFailure', error: 'Exit code 1' } : {}),
        },
        ham,
      ),
    );
    assertSelftest(hamMsgs.some((m) => m?.includes('3 failed')), 'hammering fires on 5 calls / 3 failures');

    const serial = selftestPaths(`${session}-serial`);
    const serialTs = [
      '2026-11-10T16:29:43.400Z',
      '2026-11-10T16:29:52.978Z',
      '2026-11-10T16:30:03.749Z',
      '2026-11-10T16:30:04.888Z',
      '2026-11-10T16:30:13.606Z',
    ];
    const serialMsgs = serialTs.map((ts, idx) =>
      processInput(
        { session_id: serial.file, tool_name: idx === 3 ? 'list_dir' : 'read_file', tool_input: { f: `file-${idx}` } },
        serial,
        ts,
      ),
    );
    assertSelftest(serialMsgs.some((m) => m?.includes('[SERIAL READ CHAIN]')), 'serial read chain fires');

    const parallel = selftestPaths(`${session}-parallel`);
    const parallelMsgs = [0, 1, 2, 3, 4, 5].map((idx) =>
      processInput(
        { session_id: parallel.file, tool_name: 'read_file', tool_input: { f: `p-${idx}` } },
        parallel,
        `2026-11-10T16:30:00.${String(100 + idx * 80).padStart(3, '0')}Z`,
      ),
    );
    assertSelftest(parallelMsgs.every((m) => m === null), 'parallel read batch stays silent');

    assertSelftest(parseInput('') === null, 'empty input');
    assertSelftest(parseInput('{not json') === null, 'malformed input');
    process.stdout.write('SELFTEST: PASS\n');
    process.exit(0);
  } catch (error) {
    const label = error instanceof Error ? error.message : 'unknown';
    process.stdout.write(`SELFTEST: FAIL ${label}\n`);
    process.exit(1);
  } finally {
    if (existsSync(paths.dir)) rmSync(paths.dir, { recursive: true, force: true });
  }
}

export function run(input: PostToolUseInput): string | null {
  try {
    return processInput(input, statePaths(input.session_id));
  } catch {
    return null;
  }
}

if (import.meta.main) {
  (async () => {
    if (process.argv.includes('--selftest')) runSelftest();
    const input = parseInput(await readStdin());
    if (input) {
      const message = run(input);
      if (message) emitAdditionalContext(message, input.hook_event_name);
    }
    process.exit(0);
  })();
}
