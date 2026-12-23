import { longContextLimit, openAIStandardRate } from "@agent-devdesk/contracts/engine/long-context.js";
import type { ModelPricing } from "@agent-devdesk/contracts";
import type { Usage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export type MeteredUsage = { id: string; timestamp: string; tokens: number; usd: number | null };

type RequestTokens = Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite"> & { splitSummary?: boolean };
type RequestModel = { modelId: string; baseUrl: string };

// Pi combines the usage from history and turn-prefix summaries. Their individual
// input lengths are unavailable in the persisted entry, so don't infer a surcharge.
export function isSplitSummary(entry: SessionEntry) {
  return entry.type === "compaction" && !!entry.summary?.includes("\n\n---\n\n**Turn Context (split turn):**\n\n");
}

export function quoteRequest(usage: RequestTokens, model?: RequestModel, pricing?: ModelPricing) {
  const limit = model && longContextLimit(model.modelId, model.baseUrl);
  const input = usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  const longContext = limit == null ? null : input > limit;
  if (longContext && usage.splitSummary) return { usd: null, longContext: null, cacheSavedUsd: null };
  const rates = pricing ?? (model && openAIStandardRate(model.modelId, model.baseUrl));
  const cacheSavedUsd = rates?.cacheRead !== undefined && usage.cacheRead > 0
    ? usage.cacheRead * Math.max(0, rates.input - rates.cacheRead) * (longContext ? 2 : 1) / 1_000_000 : null;
  return { usd: estimateUsd(usage, rates, !!longContext), longContext, cacheSavedUsd };
}

function estimateUsd(usage: RequestTokens, pricing: ModelPricing | undefined, longContext: boolean) {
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
    const multiplier = longContext ? (key === "output" ? 1.5 : 2) : 1;
    dollars += tokens * (rate ?? 0) * multiplier / 1_000_000;
  }
  return dollars;
}

export function meteredUsage(sessionId: string, entry: SessionEntry, pricing?: ModelPricing, model?: RequestModel): MeteredUsage | undefined {
  const usage = entry.type === "message" && entry.message?.role === "assistant" ? entry.message.usage
    : entry.type === "compaction" || entry.type === "branch_summary" || (entry.type === "usage" && entry.kind === "cache_warm") ? entry.usage : undefined;
  const tokens = usage?.totalTokens;
  const timestamp = Date.parse(entry.timestamp);
  if (!usage || !tokens || !Number.isSafeInteger(tokens) || tokens <= 0 || !Number.isFinite(timestamp) || !entry.id) return;
  const { usd } = quoteRequest({ ...usage, splitSummary: isSplitSummary(entry) }, model, pricing);
  return { id: sessionId + "/" + entry.id, timestamp: new Date(timestamp).toISOString(), tokens, usd };
}
