import type { Api, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { buildSessionProjection, findCutPoint, type SessionManager, type SessionBeforeCompactEvent, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { contextPolicy, defaultContext, type ContextSettings } from "@agent-devdesk/contracts/engine/model-settings.js";

// Only this local error is eligible for the SDK's one compact-and-continue
// attempt. It must be recognizable by isContextOverflow and never sent on the wire.
export const localOverflow = "Agent-Devdesk local request exceeds the context window budget";

export function configureCompaction(settings: SettingsManager, model: Model<Api>, policy: ContextSettings) {
  const original = settings.getCompactionSettings(model);
  const threshold = contextPolicy(model.id, model.baseUrl, model.contextWindow, policy).threshold ?? model.contextWindow;
  // shouldCompact uses >, whereas the configured percentage is inclusive.
  settings.applyOverrides({ compaction: {
    enabled: policy.autoCompact,
    modelOverrides: { [`${model.provider}/${model.id}`]: { reserveTokens: model.contextWindow - threshold + 1 } },
  } });
  return original.reserveTokens;
}

// Pi 1.11 uses the model's full output limit for compaction. Keep Devdesk's smaller
// limits separate from the trigger. Pi reuses the request context for a retry, and
// creates a second context for a split turn's prefix, under the same abort signal.
export class SummaryBudget {
  private readonly runs = new WeakMap<AbortSignal, { reserve: number; split: boolean; history: boolean; first?: object }>();

  prepare({ signal, preparation }: SessionBeforeCompactEvent, reserve: number) {
    this.runs.set(signal, {
      reserve, split: preparation.isSplitTurn && preparation.turnPrefixMessages.length > 0,
      history: preparation.messagesToSummarize.length > 0,
    });
  }

  request(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) {
    const run = options?.signal && this.runs.get(options.signal);
    if (!run) return { context };
    run.first ??= context;
    const prefix = run.split && (!run.history || run.first !== context);
    const cap = Math.max(1, Math.floor(run.reserve * (prefix ? 0.5 : 0.8)));
    const maxTokens = Math.min(cap, model.maxTokens > 0 ? model.maxTokens : cap, options?.maxTokens ?? cap);
    // Reasoning shares the output cap with the handoff. Leave room for both,
    // and keep Pi's original context intact for retries and split detection.
    const target = Math.min(prefix ? 1024 : 2048, Math.max(1, Math.floor(maxTokens / 3)));
    const instruction = `Keep the complete summary under ${target} tokens. Prioritize current goals, constraints, decisions, changed files, verification and unresolved work. Merge repeated steps and omit raw logs and code dumps.`;
    // Only the final user prompt asks for a summary. Keep prior turns verbatim.
    const prompt = context.messages.findLastIndex(message => message.role === "user");
    const messages = context.messages.map((message, index) => {
      if (index !== prompt || message.role !== "user") return message;
      const content = typeof message.content === "string"
        ? message.content + "\n\n" + instruction
        : [...message.content, { type: "text" as const, text: instruction }];
      return { ...message, content };
    });
    const reasoning = options?.reasoning;
    const lower = reasoning && ["medium", "high", "xhigh", "max"].includes(reasoning);
    return {
      context: { ...context, messages },
      options: { maxTokens, ...(lower ? { reasoning: "low" as const } : {}) },
    };
  }
}

// A soft threshold has nothing to compress when the entire conversation
// fits in the retained tail. Don't turn that into an overflow failure.
export function hasCompactableHistory(manager: SessionManager, keepRecentTokens: number) {
  return hasCompactableEntries(manager.buildSessionProjection(), keepRecentTokens);
}

export function hasCompactableEntries(projection: ReturnType<typeof buildSessionProjection>, keepRecentTokens: number) {
  const rows = projection.entries
    .filter(row => row.sourceEntry.type !== "compaction" && row.messages.some(m => m.role !== "system"))
    .map(row => row.sourceEntry);
  return rows.length > 1 && findCutPoint(rows, 0, rows.length, keepRecentTokens).firstKeptEntryIndex > 0;
}

export function requestBudget(model: Model<Api>, context: TranscriptContext, percent: number, costProtection = true) {
  // Use the same transcript and safety margin as pi-ai. A caller's deliberately
  // small output limit must not be mistaken for a context clamp.
  const room = clampMaxTokensToContext(model, context, Number.MAX_SAFE_INTEGER);
  const exhausted = room <= 1 || (model.api === "openai-responses" && room < 16);
  const { threshold } = contextPolicy(model.id, model.baseUrl, model.contextWindow, {
    ...defaultContext, thresholdPercent: percent, costProtection,
  });
  const reached = threshold !== null && estimateContextTokens(context).tokens >= threshold;
  return { exhausted, reached };
}

// On overflow the SDK may move the cut past the last visible input, as it
// assumes the omitted assistant already saw it. A local refusal was never sent.
export function preservePendingInput({ branchEntries, preparation }: SessionBeforeCompactEvent) {
  const { entries } = buildSessionProjection(branchEntries);
  const lastAssistant = entries.findLastIndex(row => row.messages.some(m => m.role === "assistant"));
  const pending = entries.findIndex((row, i) => i > lastAssistant && row.messages.some(m => m.role === "user"));
  if (pending < 0 || entries.findIndex(row => row.sourceEntry.id === preparation.firstKeptEntryId) <= pending) return true;
  const history = entries.slice(0, pending).flatMap(row =>
    row.sourceEntry.type === "compaction" ? [] : row.messages.filter(m => m.role !== "system"));
  if (!history.length) return false;
  preparation.firstKeptEntryId = entries[pending]!.sourceEntry.id;
  preparation.messagesToSummarize = history;
  preparation.turnPrefixMessages = [];
  preparation.isSplitTurn = false;
  return true;
}
