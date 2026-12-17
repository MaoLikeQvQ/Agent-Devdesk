import type { ModelPricing } from "@agent-devdesk/contracts";
import type { Usage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export type MeteredUsage = { id: string; timestamp: string; tokens: number; usd: number | null };

function estimateUsd(usage: Usage, pricing: ModelPricing | undefined) {
  if (!pricing) return null;
  const units = {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead ?? 0,
    cacheWrite: usage.cacheWrite ?? 0,
  };
  let dollars = 0;
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
    const tokens = units[key];
    const rate = pricing[key];
    if (!Number.isSafeInteger(tokens) || tokens < 0 || (tokens > 0 && rate === undefined)) return null;
    dollars += tokens * (rate ?? 0) / 1_000_000;
  }
  return dollars;
}

export function meteredUsage(sessionId: string, entry: SessionEntry, pricing?: ModelPricing): MeteredUsage | undefined {
  const usage = entry.type === "message" && entry.message?.role === "assistant" ? entry.message.usage
    : entry.type === "compaction" || entry.type === "branch_summary" ? entry.usage : undefined;
  const tokens = usage?.totalTokens;
  const timestamp = Date.parse(entry.timestamp);
  if (!usage || !tokens || !Number.isSafeInteger(tokens) || tokens <= 0 || !Number.isFinite(timestamp) || !entry.id) return;
  return { id: sessionId + "/" + entry.id, timestamp: new Date(timestamp).toISOString(), tokens, usd: estimateUsd(usage, pricing) };
}
