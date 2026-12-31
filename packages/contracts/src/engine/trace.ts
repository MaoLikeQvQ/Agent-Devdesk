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
  /** UTF-16 position in the visible workspace reply at the start of this action. */
  textOffset?: number;
};

export type ToolTrace = TraceBase & {
  kind: "tool";
  name: string;
  /** Completed image or GIF, resolved through the owning session's media API. */
  mediaAssetId?: string;
  browserAction?: BrowserAction;
  investigationName?: string;
  investigations?: Record<TraceBase["status"], number> & { tokens: number };
  path?: string;
  /** Absent on older traces. An explicit, redacted path is never the default. */
  scope?: "default" | "explicit";
  hiddenFields?: ("path" | "pattern" | "glob")[];
  pattern?: string;
  glob?: string;
  command?: string;
  hasLocalCommand?: true;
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

// A poll may have already supplied the final result before buffered events
// arrive. Update only a running entry and retain its original position.
export function updateMainTrace(entries: SessionTrace[] = [], next: SessionTrace) {
  const index = entries.findIndex(item => item.id === next.id);
  if (index < 0) {
    if (entries.length < 100) return [...entries, next];
    // The trace is the only link from a reply to its media. Keep these links
    // even when later tools push them out of the 100 most recent activities.
    const start = entries.length - 99;
    const kept = entries.filter((item, i) => i >= start || (item.kind === "tool" && item.mediaAssetId));
    return [...kept, next];
  }
  if (entries[index].status !== "running" || next.status === "running") return entries;
  const result = entries.slice();
  result[index] = next;
  return result;
}

// Only available through the local, owner-scoped command detail endpoint.
// Never embed this object in session history, model input or exported events.
export type LocalCommandDetail = {
  /** Live only. A session check waiting for approval has not started its clock. */
  progress?: { startedAt?: number; lastOutputAt?: number; timeoutMs?: number };
  command?: string;
  output: string;
  error?: string;
  exitCode?: number;
  truncated?: boolean;
};
