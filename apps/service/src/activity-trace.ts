import { commandResult, type CommandScope, type LocalCommands } from "./local-commands.js";
import { randomUUID } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { CompactionTrace, ToolTrace } from "@agent-devdesk/contracts/engine/trace.js";
import { isBrowserAction } from "@agent-devdesk/contracts/engine/browser.js";
import { sdkToolPath, toolText } from "./engine/activity.js";
import { sensitive } from "./engine/knowledge-events.js";
import { scanRules } from "./privacy/rules.js";

type Skill = { name: string; filePath: string };
type Start = Extract<AgentSessionEvent, { type: "tool_execution_start" }>;
type End = Extract<AgentSessionEvent, { type: "tool_execution_end" }>;
type Compact = Extract<AgentSessionEvent, { type: "compaction_start" | "compaction_end" }>;
const searches = new Set(["find", "ls", "grep"]);
const elapsed = (start: number) => Math.max(0, Math.round(performance.now() - start));
const natural = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// wait_agent can address a single investigator. Count only the agents returned
// by this call, not the token total for the whole group.
function investigationCounts(result: End["result"]): ToolTrace["investigations"] {
  const text = result?.content?.[0]?.text;
  if (typeof text !== "string" || text.length > 100_000) return;
  try {
    const agents: unknown = JSON.parse(text)?.agents;
    if (!Array.isArray(agents) || agents.length > 3) return;
    const counts = { running: 0, completed: 0, failed: 0, cancelled: 0, tokens: 0 };
    for (const agent of agents) {
      const status: unknown = agent?.status;
      if (status !== "running" && status !== "completed" && status !== "failed" && status !== "cancelled") return;
      if (!natural(agent.tokens) || !natural(counts.tokens + agent.tokens)) return;
      counts[status]++;
      counts.tokens += agent.tokens;
    }
    return counts;
  } catch { /* No public summary for partial or malformed tool output. */ }
}

// Count returned entries only when the SDK supplies a complete list. Never
// persist a snippet of the result (which can include source code and memory).
function countResults(name: string, result: End["result"]) {
  if (name === "search_memory" || name === "search_knowledge") {
    if (Array.isArray(result?.details)) return result.details.length;
    const text = result?.content?.[0]?.text;
    if (typeof text !== "string" || text.length > 100_000) return;
    try {
      const matches: unknown = JSON.parse(text);
      if (Array.isArray(matches)) return matches.length;
    } catch { /* An incomplete result has no reliable count. */ }
    return;
  }
  if (!searches.has(name)) return;
  if (natural(result?.details?.matchCount)) return result.details.matchCount;
  if ((result?.details && Object.keys(result.details).length) || result?.content?.length !== 1) return;
  const text = result.content[0]?.text;
  if (typeof text !== "string" || !text) return;
  if (name === "grep") {
    if (text === "No matches found") return 0;
    return text.match(/^.+?:\d+: /gm)?.length;
  }
  if (text === (name === "ls" ? "(empty directory)" : "No files found matching pattern")) return 0;
  return text.trimEnd().split("\n").length;
}

export class ActivityRecorder {
  private tools = new Map<string, { trace: ToolTrace; start: number; local?: ReturnType<LocalCommands["start"]> }>();
  private compression?: { id: string; start: number };

  constructor(private cwd: string, private secret?: string, private skills: Skill[] = [], private commands?: CommandScope) {}

  private visible(value: unknown, max = 240): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= max &&
      !(this.secret && value.includes(this.secret)) && !sensitive(value) &&
      !/[\p{Cc}\p{Cf}]|secret|password|passwd|bearer|authorization|cookie|api[_-]?key|\btoken\b|\.env\b|\.ssh\b|:\/\/|\b[A-Za-z0-9_-]{40,}\b/iu.test(value);
  }

  start(event: Start, hidden = false) {
    const tool = this.visible(event.toolName, 128) && /^[\w.-]+$/.test(event.toolName) ? event.toolName : "other";
    const name = tool === "session_edit" ? "edit" : tool === "session_create" ? "write" : tool === "session_check" ? "run_check" : tool;
    const trace: ToolTrace = { id: randomUUID(), kind: "tool", status: "running", name };
    const call = { trace, start: performance.now() };
    this.tools.set(event.toolCallId, call);
    if (hidden) return trace;
    const args = event.args ?? {};
    if (name === "spawn_agent") {
      const label = typeof args.name === "string" ? args.name.trim() : "";
      const goal = typeof args.goal === "string" ? args.goal.trim() : "";
      if (this.visible(label, 32) && label !== goal &&
          /^[\p{Script=Han}A-Za-z0-9 _.-]+$/u.test(label) &&
          !/凭据|密码|密钥|令牌|token|\d{7,}|[a-z0-9_-]{24,}/i.test(label))
        trace.investigationName = label;
      return trace;
    }
    if (name === "browser") {
      if (isBrowserAction(args.action)) trace.browserAction = args.action;
      return trace;
    }
    if (name === "bash" || name === "run_check") {
      const command = args.command;
      if (this.commands) {
        const { log, owner, configuredCommand } = this.commands;
        const actual = typeof command === "string" ? command : name === "run_check" ? configuredCommand?.() : undefined;
        const local = log.start(owner, trace.id, event.toolName, event.toolCallId, actual);
        this.tools.set(event.toolCallId, { ...call, local });
        trace.hasLocalCommand = true;
      }
      // Only simple local commands. Drop credentials, assignments, shell
      // interpolation, redirects and script bodies as a whole.
      if (this.visible(command, 360) &&
          !scanRules({ source: "model", text: command }).length &&
          /^(?:git|ls|pwd|cat|head|tail|wc|rg|grep|find|pnpm|npm|yarn|cargo|go|pytest|tsc|vitest|eslint|make|tree)\b/.test(command) &&
          !/[=`$;&|<>~]|(?:^|[\s'"])(?:\/|\.\.\/)|\s-(?:c|e|exec)\s/.test(command))
        trace.command = command;
      return trace;
    }
    if (!searches.has(name) && !["read", "edit", "write"].includes(name)) return trace;
    const path = sdkToolPath(this.cwd, args.path ?? args.file_path ?? (searches.has(name) ? "." : undefined));
    if (!path) return trace;
    const skill = this.skills.find(item => item.filePath === path);
    if (skill) {
      if (this.visible(skill.name)) trace.skill = skill.name;
      return trace;
    }
    const local = relative(this.cwd, path) || ".";
    if (isAbsolute(local) || local.split(sep)[0] === ".." || !this.visible(local)) return trace;
    trace.path = local;
    if (name === "read" && natural(args.offset)) trace.offset = args.offset;
    if ((name === "read" || searches.has(name)) && natural(args.limit)) trace.limit = args.limit;
    if (name === "grep" || name === "find") {
      if (this.visible(args.pattern) && !isAbsolute(args.pattern)) trace.pattern = args.pattern;
      if (this.visible(args.glob) && !isAbsolute(args.glob)) trace.glob = args.glob;
    }
    return trace;
  }

  update(event: Extract<AgentSessionEvent, { type: "tool_execution_update" }>) {
    const local = this.tools.get(event.toolCallId)?.local;
    if (!local) return false;
    local.snapshot(toolText(event.partialResult));
    return true;
  }

  close() {
    for (const call of this.tools.values()) call.local?.finish();
    this.tools.clear();
  }

  end(event: End, cancelled = false): ToolTrace | undefined {
    const call = this.tools.get(event.toolCallId);
    if (!call) return;
    this.tools.delete(event.toolCallId);
    const trace: ToolTrace = { ...call.trace, status: event.isError ? "failed" : "completed", elapsedMs: elapsed(call.start) };
    if (trace.name === "browser" && event.result?.details?.requiresHuman === true) trace.browserAction = "handoff";
    const count = !event.isError && countResults(trace.name, event.result);
    if (natural(count)) trace.count = count;
    if (!event.isError && (trace.name === "list_agents" || trace.name === "wait_agent"))
      trace.investigations = investigationCounts(event.result);
    if (trace.name === "bash" || trace.name === "run_check") {
      const result = commandResult(trace.name, event.result);
      if (result.exitCode !== undefined) trace.exitCode = result.exitCode;
      if (cancelled) trace.status = "cancelled";
      else if (result.failed) trace.status = "failed";
      call.local?.finish(cancelled ? undefined : result, event.isError);
    }
    return trace;
  }

  compact(event: Compact): CompactionTrace {
    if (event.type === "compaction_start") {
      this.compression = { id: randomUUID(), start: performance.now() };
      return { kind: "compaction", id: this.compression.id, reason: event.reason, status: "running" };
    }
    const current = this.compression;
    this.compression = undefined;
    const trace: CompactionTrace = {
      kind: "compaction", id: current?.id ?? randomUUID(), reason: event.reason,
      status: event.aborted ? "cancelled" : event.result ? "completed" : "failed",
    };
    if (current) trace.elapsedMs = elapsed(current.start);
    if (natural(event.result?.tokensBefore)) trace.tokensBefore = event.result.tokensBefore;
    if (natural(event.result?.estimatedTokensAfter)) trace.estimatedTokensAfter = event.result.estimatedTokensAfter;
    if (event.errorMessage?.endsWith("generation hit the token cap and the summary is incomplete")) trace.outputLimit = true;
    return trace;
  }
}
