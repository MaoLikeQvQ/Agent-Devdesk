// Public activity only. Never include raw SDK arguments, output, errors or summaries.
type TraceBase = {
  id: string;
  status: "running" | "completed" | "failed" | "cancelled";
  elapsedMs?: number;
};

export type ToolTrace = TraceBase & {
  kind: "tool";
  name: string;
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
