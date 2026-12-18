import { contextPolicy, defaultContext } from "@agent-devdesk/contracts/engine/model-settings.js";
import { openAIStandardRate } from "@agent-devdesk/contracts/engine/long-context.js";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { isSplitSummary, quoteRequest } from "./model-usage.js";
import type {
  MainActivity,
  MainDetail,
  ModelPricing,
  SessionModelContext,
  SessionPreferences,
  SessionStats,
  TaskDetail,
} from "@agent-devdesk/contracts";
import { messageBreakdown, recentBudget } from "./session-context.js";
import { hasCompactableEntries } from "../engine/context-budget.js";
import { buildSessionProjection, parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { readFileSync, statSync } from "node:fs";
import type { RoleId } from "../domain/domain.js";
import type { Store } from "../storage/store.js";
import { resolveRoleModel } from "../workflow/role-run.js";
import { actorSession } from "./actor-session.js";

const DEFAULT_CONTEXT_WINDOW = 256_000;
const MAX_TURN_DURATION_MS = 86_400_000;
const PARSE_CACHE_LIMIT = 128;

type ModelBucket = {
  lastContextTokens: number;
  peakContextTokens: number;
};

type ParsedTranscript = {
  turns: number;
  steps: number;
  toolCalls: number;
  total: number;
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning?: number;
  lastModelId?: string;
  postCompactTokens?: number;
  breakdown?: SessionStats["context"]["breakdown"];
  compactable?: boolean;
  lastContextTokens: number;
  lastStep?: SessionStats["context"]["lastStep"];
  byModel: Map<string, ModelBucket>;
  modelSteps: Array<{
    modelId: string;
    splitSummary?: boolean;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  }>;
};

type CacheEntry = { keep: number; mtimeMs: number; size: number; parsed: ParsedTranscript };
const transcriptCache = new Map<string, CacheEntry>();

function safeTokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function emptyTranscript(): ParsedTranscript {
  return {
    turns: 0,
    steps: 0,
    toolCalls: 0,
    total: 0,
    uncachedInput: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    lastContextTokens: 0,
    byModel: new Map(),
    modelSteps: [],
  };
}

/** 解析单个会话 JSONL 记录并按文件 mtime/size 缓存，避免高频轮询重复解析 */
function parseTranscriptFile(filePath: string | undefined, keep: number): ParsedTranscript {
  if (!filePath) return emptyTranscript();
  let stat: ReturnType<typeof statSync> | undefined;
  try {
    stat = statSync(filePath, { throwIfNoEntry: false });
  } catch {
    return emptyTranscript();
  }
  if (!stat || !stat.isFile()) return emptyTranscript();

  const cached = transcriptCache.get(filePath);
  if (cached && cached.keep === keep && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.parsed;
  }

  let content = "";
  try {
    content = readFileSync(filePath, "utf8");
  } catch {
    return emptyTranscript();
  }

  const parsed = emptyTranscript();
  let reasoningSum = 0;
  let hasReasoning = false;

  try {
    const entries = parseSessionEntries(content);
    let compacted = false;
    for (const entry of entries) {
      if (!entry || entry.type === "session") continue;

      if (entry.type === "message" && entry.message) {
        const msg = entry.message;
        if (msg.role === "user") {
          parsed.turns += 1;
          continue;
        }
        if (msg.role === "toolResult") {
          parsed.toolCalls += 1;
          continue;
        }
        if (msg.role === "assistant" && msg.usage) {
          const u = msg.usage;
          const input = safeTokenCount(u.input);
          const output = safeTokenCount(u.output);
          const cacheRead = safeTokenCount(u.cacheRead);
          const cacheWrite = safeTokenCount(u.cacheWrite);
          const rawTotal = safeTokenCount(u.totalTokens);
          const stepTotal = rawTotal > 0 ? rawTotal : input + output + cacheRead + cacheWrite;

          parsed.steps += 1;
          parsed.uncachedInput += input;
          parsed.cacheRead += cacheRead;
          parsed.cacheWrite += cacheWrite;
          parsed.output += output;
          parsed.total += stepTotal;

          if (typeof u.reasoning === "number" && Number.isFinite(u.reasoning) && u.reasoning >= 0) {
            hasReasoning = true;
            reasoningSum += u.reasoning;
          }

          if (stepTotal > 0) compacted = false;
          const stepInput = input + cacheRead + cacheWrite;
          const stepContext = Math.max(stepInput + output, stepTotal);
          const stepModel = typeof msg.model === "string" && msg.model.trim() ? msg.model.trim() : "";

          parsed.lastContextTokens = stepContext;
          if (stepModel) parsed.lastModelId = stepModel;
          // The assistant timestamp starts with the request, and the entry is appended on message_end.
          const requestMs = Date.parse(entry.timestamp) - msg.timestamp;
          const outputTokensPerSecond = output > 0 && requestMs > 0 && requestMs < MAX_TURN_DURATION_MS &&
            msg.stopReason !== "aborted" && msg.stopReason !== "error" && msg.stopReason !== "deferred"
            ? output * 1000 / requestMs : undefined;
          parsed.lastStep = {
            cacheRead,
            newInput: input + cacheWrite,
            output,
            ...(outputTokensPerSecond !== undefined ? { outputTokensPerSecond } : {}),
            cacheReuseRate: stepInput > 0 ? cacheRead / stepInput : null,
          };

          if (stepModel) {
            const existing = parsed.byModel.get(stepModel);
            if (existing) {
              existing.lastContextTokens = stepContext;
              if (stepContext > existing.peakContextTokens) existing.peakContextTokens = stepContext;
            } else {
              parsed.byModel.set(stepModel, { lastContextTokens: stepContext, peakContextTokens: stepContext });
            }
          }

          parsed.modelSteps.push({ modelId: stepModel, input, output, cacheRead, cacheWrite });
        }
        continue;
      }

      if (entry.type === "compaction") compacted = true;
      if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage) {
        const u = entry.usage;
        const input = safeTokenCount(u.input);
        const output = safeTokenCount(u.output);
        const cacheRead = safeTokenCount(u.cacheRead);
        const cacheWrite = safeTokenCount(u.cacheWrite);
        const rawTotal = safeTokenCount(u.totalTokens);
        const stepTotal = rawTotal > 0 ? rawTotal : input + output + cacheRead + cacheWrite;

        parsed.uncachedInput += input;
        parsed.cacheRead += cacheRead;
        parsed.cacheWrite += cacheWrite;
        parsed.output += output;
        parsed.total += stepTotal;
        parsed.modelSteps.push({ modelId: "", input, output, cacheRead, cacheWrite, splitSummary: isSplitSummary(entry) });
      }
    }
    // Cache only the counts. A usage block from before compaction is stale.
    const projection = buildSessionProjection(entries.filter(entry => entry.type !== "session"));
    parsed.breakdown = messageBreakdown(projection);
    parsed.compactable = entries.at(-1)?.type !== "compaction" && hasCompactableEntries(projection, keep);
    if (compacted) parsed.postCompactTokens = Object.values(parsed.breakdown).reduce((sum, value) => sum + value, 0);
  } catch {
    return emptyTranscript();
  }

  if (hasReasoning) parsed.reasoning = reasoningSum;

  if (transcriptCache.size >= PARSE_CACHE_LIMIT) {
    const oldestKey = transcriptCache.keys().next().value;
    if (oldestKey) transcriptCache.delete(oldestKey);
  }
  transcriptCache.set(filePath, { keep, mtimeMs: stat.mtimeMs, size: stat.size, parsed });
  return parsed;
}

type ResolvedModelMeta = {
  modelId: string;
  contextWindow: number;
  hostname: string;
  baseUrl: string;
  costProtection?: boolean;
  pricing?: ModelPricing;
};

function safeResolveRoleModel(
  store: Store,
  projectId: string | undefined,
  roleId: RoleId,
  preferences?: SessionPreferences,
  fallbackModelId = "",
): ResolvedModelMeta {
  try {
    const roles = store.roles(projectId);
    const role = roles.find(item => item.id === roleId);
    const { modelId, model } = resolveRoleModel(store, role, preferences);
    let hostname = "";
    try {
      hostname = new URL(model.baseUrl).hostname;
    } catch {
      hostname = "";
    }
    const provider = model.protocol === "anthropic-messages" ? "anthropic" : "openai";
    return {
      modelId,
      contextWindow: model.contextWindow ?? getBuiltinModels(provider).find(item => item.id === modelId)?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      baseUrl: model.baseUrl,
      costProtection: model.costProtection,
      hostname,
      pricing: model.pricing,
    };
  } catch {
    return { modelId: fallbackModelId, contextWindow: DEFAULT_CONTEXT_WINDOW, hostname: "", baseUrl: "" };
  }
}

function computeCosts(
  store: Store,
  parsed: ParsedTranscript,
  meta: ResolvedModelMeta,
): { estimatedUsd: number | null; cacheSavedUsd: number | null } {
  if (!parsed.modelSteps.length) return { estimatedUsd: null, cacheSavedUsd: null };

  let totalCost = 0;
  let anyCostPriced = false;
  let totalSaved = 0;
  let anySavedPriced = false;

  for (const step of parsed.modelSteps) {
    const stepModel = step.modelId || meta.modelId;
    const model = stepModel === meta.modelId ? meta : undefined;
    const pricing = model?.pricing ?? (model && openAIStandardRate(model.modelId, model.baseUrl))
      ?? (stepModel ? store.prices.lookupCached(stepModel, meta.hostname) : undefined);
    const { usd, cacheSavedUsd } = quoteRequest(step, model, pricing);
    if (usd !== null) {
      anyCostPriced = true;
      totalCost += usd;
    }
    if (cacheSavedUsd !== null) {
      anySavedPriced = true;
      totalSaved += cacheSavedUsd;
    }
  }

  return {
    estimatedUsd: anyCostPriced ? totalCost : null,
    cacheSavedUsd: anySavedPriced ? totalSaved : null,
  };
}

function buildStats(
  store: Store,
  parsed: ParsedTranscript,
  meta: ResolvedModelMeta,
  overrides: {
    turns: number;
    toolCalls: number;
    totalDurationMs: number;
    lastTurnDurationMs?: number;
    activeTurnStartedAt?: string;
  },
): SessionStats {
  const { estimatedUsd, cacheSavedUsd } = computeCosts(store, parsed, meta);
  const inputTotal = parsed.uncachedInput + parsed.cacheRead + parsed.cacheWrite;
  const cacheHitRate = inputTotal > 0 ? parsed.cacheRead / inputTotal : null;

  const activeModelId = meta.modelId || parsed.lastModelId || "";
  const activeBucket = activeModelId ? parsed.byModel.get(activeModelId) : undefined;
  let maxPeak = 0;
  for (const bucket of parsed.byModel.values()) {
    if (bucket.peakContextTokens > maxPeak) maxPeak = bucket.peakContextTokens;
  }

  const currentTokens = parsed.postCompactTokens ?? activeBucket?.lastContextTokens ?? parsed.lastContextTokens;
  const peakTokens = activeBucket?.peakContextTokens ?? maxPeak;

  const previousModels: SessionModelContext[] = [];
  for (const [modelId, bucket] of parsed.byModel.entries()) {
    if (modelId === activeModelId) continue;
    previousModels.push({
      modelId,
      contextTokens: bucket.lastContextTokens,
      peakContextTokens: bucket.peakContextTokens,
      contextWindow: null,
    });
  }

  return {
    turns: overrides.turns,
    steps: parsed.steps,
    toolCalls: overrides.toolCalls,
    totalDurationMs: overrides.totalDurationMs,
    lastTurnDurationMs: overrides.lastTurnDurationMs,
    activeTurnStartedAt: overrides.activeTurnStartedAt,
    tokens: {
      total: parsed.total,
      uncachedInput: parsed.uncachedInput,
      cacheRead: parsed.cacheRead,
      cacheWrite: parsed.cacheWrite,
      output: parsed.output,
      ...(parsed.reasoning !== undefined ? { reasoning: parsed.reasoning } : {}),
      cacheHitRate,
      estimatedUsd,
      cacheSavedUsd,
    },
    context: {
      modelId: activeModelId,
      contextWindow: meta.contextWindow,
      ...contextPolicy(activeModelId, meta.baseUrl, meta.contextWindow, { ...defaultContext, costProtection: meta.costProtection }),
      currentTokens,
      breakdown: parsed.breakdown,
      compactable: parsed.compactable ?? false,
      ...(parsed.postCompactTokens !== undefined ? { estimated: true } : {}),
      peakTokens,
      ...(parsed.lastStep && parsed.postCompactTokens === undefined ? { lastStep: parsed.lastStep } : {}),
      ...(previousModels.length ? { previousModels } : {}),
    },
  };
}

function validDurationMs(startIso?: string, endIso?: string): number | undefined {
  if (!startIso || !endIso) return undefined;
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined;
  const diff = end - start;
  return diff > 0 && diff < MAX_TURN_DURATION_MS ? diff : undefined;
}

/** 汇总主会话（Main）对话轮次、步数、Token 与上下文占用 */
export function collectMainSessionStats(
  store: Store,
  data: string,
  detail: MainDetail,
  activeActivity?: MainActivity,
): SessionStats {
  const actor = actorSession(store, data, detail.session.id, "main");
  const prefs = detail.session.target === "main" ? detail.session.preferences : undefined;
  const meta = safeResolveRoleModel(
    store,
    detail.session.projectId ?? undefined,
    "main",
    prefs,
    detail.defaults?.modelId ?? "",
  );

  const parsed = parseTranscriptFile(actor.resumeSessionFile, recentBudget(meta.contextWindow));
  let totalDurationMs = 0;
  let lastTurnDurationMs: number | undefined;
  let recordedTools = 0;
  let userMessages = 0;

  for (const msg of detail.messages) {
    if (msg.role === "user") userMessages += 1;
    if (msg.activity?.total) recordedTools += msg.activity.total;
    if (msg.role === "assistant" && msg.activity?.startedAt) {
      const dur = validDurationMs(msg.activity.startedAt, msg.createdAt);
      if (dur !== undefined) {
        totalDurationMs += dur;
        lastTurnDurationMs = dur;
      }
    }
  }

  return buildStats(store, parsed, meta, {
    turns: Math.max(parsed.turns, userMessages),
    toolCalls: Math.max(parsed.toolCalls, recordedTools + (activeActivity?.total ?? 0)),
    totalDurationMs,
    lastTurnDurationMs,
    activeTurnStartedAt: activeActivity?.startedAt,
  });
}

/** 汇总任务会话（TaskLead）对话轮次、步数、Token 与上下文占用 */
export function collectTaskSessionStats(
  store: Store,
  data: string,
  detail: TaskDetail,
): SessionStats {
  const actorKey = "lead-" + (detail.task.goalVersion ?? 1) + "-" + detail.task.revision;
  const actor = actorSession(store, data, detail.task.id, actorKey);
  const meta = safeResolveRoleModel(store, detail.task.projectId, "taskLead");

  const parsed = parseTranscriptFile(actor.resumeSessionFile, recentBudget(meta.contextWindow));
  const leadRuns = detail.runs.filter(run => !run.workerId);
  let totalDurationMs = 0;
  let lastTurnDurationMs: number | undefined;
  let activeTurnStartedAt: string | undefined;

  for (const run of leadRuns) {
    if (run.status === "running" && !run.endedAt) {
      activeTurnStartedAt = run.startedAt;
      continue;
    }
    const dur = validDurationMs(run.startedAt, run.endedAt);
    if (dur !== undefined) {
      totalDurationMs += dur;
      lastTurnDurationMs = dur;
    }
  }

  const userMessages = detail.messages.filter(msg => msg.role === "user").length;
  return buildStats(store, parsed, meta, {
    turns: Math.max(parsed.turns, userMessages, leadRuns.length),
    toolCalls: parsed.toolCalls,
    totalDurationMs,
    lastTurnDurationMs,
    activeTurnStartedAt,
  });
}
