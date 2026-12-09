/**
 * transcript-evidence.ts — ground-truth evidence extraction for verification hooks.
 *
 * Parses Claude Code and Grok Build JSONL transcripts into an ordered event index
 * so CommitVerificationGate and Stop hooks can verify whether required tests or
 * probes actually ran after the last code mutation and succeeded.
 *
 * Fail-OPEN on every read/parse ambiguity.
 */

import { existsSync, readFileSync } from "node:fs";

export type EventKind =
  | "edit"
  | "deploy"
  | "probe"
  | "interceptor-nav"
  | "interceptor-interact"
  | "interceptor-capture"
  | "test-run"
  | "command"
  | "read-image"
  | "agent-result"
  | "user-text";

export interface TxEvent {
  seq: number;
  kind: EventKind;
  tool: string;
  target: string;
  resultText: string;
  isError: boolean;
  isCode: boolean;
}

const CAP_BYTES = 8 * 1024 * 1024;

function safeRead(path: string): string | null {
  try {
    if (!existsSync(path)) return null;
    const buf = readFileSync(path);
    if (buf.length > CAP_BYTES) return buf.subarray(buf.length - CAP_BYTES).toString("utf-8");
    return buf.toString("utf-8");
  } catch {
    return null;
  }
}

function eTLD1(host: string): string {
  const parts = host.replace(/^https?:\/\//, "").split("/")[0]!.split(":")[0]!.split(".");
  return parts.length <= 2 ? parts.join(".") : parts.slice(-2).join(".");
}

function extractHost(cmd: string): string {
  const m = cmd.match(/https?:\/\/([^\s"'/]+)/i);
  return m ? eTLD1(m[1]!) : "";
}

const DEPLOY_RE = /\b(wrangler(@\S+)?\s+(pages\s+)?deploy|bun\s+run\s+deploy|pages\s+deploy)\b/i;
const TEST_RE =
  /\b(bun\s+test|pytest|uv\s+run\s+pytest|go\s+test|cargo\s+test|vitest|npm\s+(run\s+)?test|jest|deno\s+test|make\s+test|tlc|lake\s+(?:build|test)|lean)\b|\.\/doit\.sh\s+(?:unittest|test|standard|integration-test)\b|\bstatechart\b|\bdataform\s+compile\b|\bbq\s+query\b[^\n]*--dry_run/i;
const INTERCEPTOR_RE = /\binterceptor\b|Capture\.sh|Interceptor\/Tools/i;
const NAV_RE = /\b(open|navigate|goto)\b/i;
const INTERACT_RE = /\b(click|type|fill|submit|act\b|keys)\b/i;
const CAPTURE_RE = /\b(screenshot|capture|scrub)\b/i;
const PROBE_RE = /\bcurl\b|\bhttpie\b/i;
const IMG_RE = /\.(png|jpe?g|webp)\b/i;
const ERROR_MARKERS =
  /\bHTTP[/ ]?\d(\.\d)?\s+[45]\d\d\b|\b(internal server error|traceback|connection refused|timed out|command not found|permission denied)\b|"?is_error"?\s*[:=]\s*true|\bexit\s+(code\s+)?[1-9]\d*\b/i;
const HTTP_SUCCESS = /\bHTTP[/ ]?\d(\.\d)?\s+[23]\d\d\b|set-cookie|location:\s*\//i;

export function testResultPassed(text: string): boolean {
  if (/\b(\d+)\s+fail(ed|ing|ures?)?\b/i.test(text)) {
    const f = text.match(/\b(\d+)\s+fail/i);
    if (f && Number(f[1]) > 0) return false;
  }
  if (/\b0\s+pass\b/i.test(text)) return false;
  return (
    /\b([1-9]\d*)\s+pass(?:ed)?\b/i.test(text) ||
    /\bexit(\s+code)?\s+0\b/i.test(text) ||
    /\ball\s+(tests?\s+)?(pass|green)/i.test(text) ||
    /(?:^|\n)ok\s+\S+/m.test(text) ||
    /DONE\s+[1-9]\d*\s+tests?/i.test(text) ||
    /(?:^|\n)\s*PASS\s*(?:$|\n)/m.test(text) ||
    /Build completed successfully/i.test(text)
  );
}

interface RawEntry {
  type?: string;
  role?: string;
  message?: any;
  content?: any;
  tool_call_id?: string;
  tool_calls?: any[];
  is_error?: boolean;
}

export function parseTurnEvents(
  transcriptPath: string,
  opts?: { sessionWindow?: boolean },
): TxEvent[] {
  const raw = safeRead(transcriptPath);
  if (!raw) return [];

  const lines = raw.split("\n");
  const results = new Map<string, { text: string; isError: boolean }>();
  const parsed: { i: number; entry: RawEntry }[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (
      !line ||
      (!line.includes("tool_use") &&
        !line.includes("tool_calls") &&
        !line.includes("tool_result") &&
        !line.includes('"user"') &&
        !line.includes('"human"'))
    ) {
      continue;
    }
    let entry: RawEntry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    parsed.push({ i, entry });
    if (entry.type === "tool_result" && entry.tool_call_id) {
      const text = typeof entry.content === "string" ? entry.content : JSON.stringify(entry.content ?? "");
      results.set(entry.tool_call_id, { text: String(text).slice(0, 4000), isError: entry.is_error === true });
    }
    const content = entry.message?.content ?? entry.content;
    if (Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === "tool_result" && b.tool_use_id) {
          const text =
            typeof b.content === "string"
              ? b.content
              : Array.isArray(b.content)
                ? b.content.map((c: any) => c?.text ?? "").join(" ")
                : "";
          results.set(b.tool_use_id, { text: String(text).slice(0, 4000), isError: b.is_error === true });
        }
      }
    }
  }

  let turnStart = 0;
  if (!opts?.sessionWindow) {
    for (let k = parsed.length - 1; k >= 0; k--) {
      const e = parsed[k]!.entry;
      const role = e.role ?? e.message?.role ?? e.type;
      if (role === "user" || role === "human") {
        const content = e.message?.content ?? e.content;
        const isToolResultOnly = Array.isArray(content) && content.every((b: any) => b?.type === "tool_result");
        const hasText =
          typeof content === "string"
            ? content.trim().length > 0
            : Array.isArray(content) && content.some((b: any) => b?.type === "text" && b.text?.trim());
        if (!isToolResultOnly && hasText) {
          turnStart = k;
          break;
        }
      }
    }
  }

  const events: TxEvent[] = [];
  let seq = 0;
  for (let k = turnStart; k < parsed.length; k++) {
    const e = parsed[k]!.entry;
    const toolUses: { id?: string; name: string; input: any }[] = [];
    const content = e.message?.content ?? e.content;
    if (Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === "tool_use") {
          toolUses.push({ id: b.id, name: String(b.name ?? ""), input: b.input ?? {} });
        }
      }
    }
    if (Array.isArray(e.tool_calls)) {
      for (const tc of e.tool_calls) {
        const rawArgs = tc?.function?.arguments ?? tc?.arguments ?? "{}";
        let parsedArgs: any = {};
        try {
          parsedArgs = typeof rawArgs === "string" ? JSON.parse(rawArgs) : (rawArgs ?? {});
        } catch {}
        toolUses.push({
          id: tc?.id,
          name: String(tc?.function?.name ?? tc?.name ?? ""),
          input: parsedArgs,
        });
      }
    }
    for (const b of toolUses) {
      const name = b.name;
      const input = b.input ?? {};
      const res = b.id ? results.get(b.id) : undefined;
      const resultText = res?.text ?? "";
      const isErrorFlag = res?.isError === true || (resultText ? ERROR_MARKERS.test(resultText) : false);
      const push = (kind: EventKind, target: string, isCode = false) =>
        events.push({ seq: seq++, kind, tool: name, target, resultText, isError: isErrorFlag, isCode });

      if (name === "Edit" || name === "Write" || name === "NotebookEdit" || name === "search_replace" || name === "write") {
        const p = String(input.file_path ?? input.target_file ?? input.notebook_path ?? "");
        const isCode = !!p && !/\.(md|markdown|txt)$|\/MEMORY\/|\/ISA\.md$|ISA\.md$/i.test(p);
        push("edit", p, isCode);
      } else if (name === "Bash" || name === "run_terminal_command") {
        const cmd = String(input.command ?? "");
        if (DEPLOY_RE.test(cmd)) push("deploy", extractHost(cmd));
        else if (INTERCEPTOR_RE.test(cmd)) {
          if (CAPTURE_RE.test(cmd)) push("interceptor-capture", extractHost(cmd));
          else if (INTERACT_RE.test(cmd)) push("interceptor-interact", extractHost(cmd));
          else if (NAV_RE.test(cmd)) push("interceptor-nav", extractHost(cmd));
          else push("interceptor-nav", extractHost(cmd));
        } else if (TEST_RE.test(cmd) && !/--dry-run/.test(cmd)) push("test-run", cmd.slice(0, 2000));
        else if (PROBE_RE.test(cmd) && !/localhost:8888\/notify/.test(cmd))
          push("probe", extractHost(cmd) || cmd.slice(0, 2000));
        else push("command", cmd.slice(0, 2000));
      } else if (name === "WebFetch" || name === "web_fetch") {
        push("probe", eTLD1(String(input.url ?? "")));
      } else if (name === "Read" || name === "read_file") {
        const p = String(input.file_path ?? input.target_file ?? "");
        if (IMG_RE.test(p)) push("read-image", p);
      } else if (name === "Agent" || name === "Task" || name === "spawn_subagent") {
        push("agent-result", String(input.description ?? name));
      } else if (name === "use_tool") {
        push("command", String(input.tool_name ?? "") + " " + JSON.stringify(input.tool_input ?? {}).slice(0, 500));
      }
    }
  }
  return events;
}

export function lastCodeMutationSeq(ev: TxEvent[]): number {
  let s = -1;
  for (const e of ev) if ((e.kind === "edit" && e.isCode) || e.kind === "deploy") s = Math.max(s, e.seq);
  return s;
}

export function hadDeploy(ev: TxEvent[]): boolean {
  return ev.some((e) => e.kind === "deploy");
}

export function hadCodeEdit(ev: TxEvent[]): boolean {
  return ev.some((e) => e.kind === "edit" && e.isCode);
}

export function flowExercised(ev: TxEvent[]): boolean {
  const after = lastCodeMutationSeq(ev);
  const post = ev.filter((e) => e.seq > after);
  const interacted = post.some((e) => e.kind === "interceptor-interact" && !e.isError);
  const navved = post.some((e) => (e.kind === "interceptor-nav" || e.kind === "interceptor-capture") && !e.isError);
  if (interacted && navved) return true;
  return post.some(
    (e) => (e.kind === "probe" || e.kind === "interceptor-nav") && !e.isError && HTTP_SUCCESS.test(e.resultText),
  );
}

export function testPassedAfterEdit(ev: TxEvent[]): boolean {
  const after = lastCodeMutationSeq(ev);
  return ev.some((e) => e.seq > after && e.kind === "test-run" && !e.isError && testResultPassed(e.resultText));
}
