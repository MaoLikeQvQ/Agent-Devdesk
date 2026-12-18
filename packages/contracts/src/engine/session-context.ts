export type CompactBlock = "busy" | "archived" | "unloaded" | "short" | "changed";
export type CompactionReceipt = {
  before: number;
  estimatedAfter: number;
  durationMs: number;
};
export type SessionContext = {
  blocked?: CompactBlock;
  modelId?: string;
  currentTokens?: number;
  estimated?: boolean;
  contextWindow?: number;
  threshold?: number | null;
  longContextLimit?: number | null;
  breakdown?: Record<"user" | "assistant" | "tools" | "summary" | "other", number>;
  estimatedUsd?: number | null;
  longContextRequests?: number | null;
  tokens?: { input: number; cacheRead: number; cacheWrite: number; output: number; total: number };
};
