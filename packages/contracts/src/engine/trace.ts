import type { BrowserAction } from "./browser.js";

const collaborationTools = new Set([
  "spawn_agent", "list_agents", "wait_agent", "cancel_agent", "send_agent_message",
  "publish_finding", "read_shared_context", "resolve_finding",
]);

export function isCollaborationTool(name: string) {
  return collaborationTools.has(name);
}

// Public activity only. Never include raw SDK arguments, output, errors or summaries.
type TraceBase = {
  id: string;
  status: "running" | "completed" | "failed" | "cancelled";
  elapsedMs?: number;
};

export type ToolTrace = TraceBase & {
  kind: "tool";
  name: string;
  browserAction?: BrowserAction;
  investigationName?: string;
  investigations?: Record<TraceBase["status"], number> & { tokens: number };
  path?: string;
  pattern?: string;
  glob?: string;
  command?: string;
  skill?: string;
  offset?: number;
  limit?: number;
  count?: number;
  exitCode?: number;
};

export type CompactionTrace = TraceBase & {
  kind: "compaction";
  reason: "threshold" | "overflow" | "manual";
  tokensBefore?: number;
  estimatedTokensAfter?: number;
  outputLimit?: boolean;
};

export type SessionTrace = ToolTrace | CompactionTrace;
