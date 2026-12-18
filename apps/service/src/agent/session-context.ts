import { estimateTokens, type AgentSession, type SessionManager } from "@earendil-works/pi-coding-agent";
import type { CompactBlock, CompactionReceipt, SessionContext } from "@agent-devdesk/contracts/engine/session-context.js";
import { contextPolicy, type ContextSettings } from "@agent-devdesk/contracts/engine/model-settings.js";
import { AppError } from "../domain/domain.js";
import { hasCompactableEntries } from "../engine/context-budget.js";

type Projection = ReturnType<SessionManager["buildSessionProjection"]>;

export function recentBudget(contextWindow: number) {
  return Math.min(20_000, Math.floor(contextWindow / 4));
}

function compactBlock(session: AgentSession, projection?: Projection): CompactBlock | undefined {
  if (!session.isIdle || session.pendingMessageCount || session.isCompacting) return "busy";
  if (!session.model) return "unloaded";
  const manager = session.sessionManager;
  if (manager.getBranch().at(-1)?.type === "compaction" ||
    !hasCompactableEntries(projection ?? manager.buildSessionProjection(), session.settingsManager.getCompactionKeepRecentTokens(session.model))) return "short";
}

export function messageBreakdown(projection: Projection) {
  const breakdown = { user: 0, assistant: 0, tools: 0, summary: 0, other: 0 };
  for (const message of projection.messages) {
    const role = message.role;
    const group = role === "assistant" || role === "user" ? role : role === "toolResult" ? "tools"
      : role === "compactionSummary" ? "summary" : "other";
    breakdown[group] += estimateTokens(message);
  }
  return breakdown;
}

export function sessionContext(session: AgentSession, settings?: ContextSettings): SessionContext {
  const model = session.model;
  const projection = session.sessionManager.buildSessionProjection();
  const breakdown = messageBreakdown(projection);
  const stats = session.getSessionStats();
  return {
    modelId: model?.id, contextWindow: model?.contextWindow, breakdown, tokens: stats.tokens,
    estimated: stats.contextUsage?.tokens == null,
    currentTokens: stats.contextUsage?.tokens ?? Object.values(breakdown).reduce((sum, value) => sum + value, 0),
    ...(model && contextPolicy(model.id, model.baseUrl, model.contextWindow, settings)),
    blocked: compactBlock(session, projection),
  };
}

export function compactError(reason: CompactBlock) {
  const messages = {
    busy: "会话正在执行或有待处理的消息，请稍后再试",
    archived: "请先恢复已归档的会话或任务",
    unloaded: "请先在当前会话完成一轮对话",
    short: "没有可压缩的早期记录，近期对话会保留原文",
    changed: "模型配置已更改，请先使用当前模型完成一轮对话",
  };
  return new AppError(409, "COMPACT_" + reason.toUpperCase(), messages[reason]);
}

export async function compactSession(session: AgentSession, signal: AbortSignal): Promise<CompactionReceipt> {
  // SDK compact() aborts the active turn first. Owners must also hold the session
  // against new turns until the SDK has persisted its compaction entry.
  const reason = compactBlock(session);
  if (reason) throw compactError(reason);
  const started = Date.now();
  const abort = () => session.abortCompaction();
  const unsubscribe = session.subscribe(event => {
    if (event.type === "compaction_start" && signal.aborted) abort();
  });
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const result = await session.compact();
    return {
      before: result.tokensBefore,
      estimatedAfter: result.estimatedTokensAfter ?? sessionContext(session).currentTokens ?? 0,
      durationMs: Date.now() - started,
    };
  } catch {
    if (signal.aborted) throw new AppError(409, "COMPACT_STOPPED", signal.reason?.name === "TimeoutError" ? "压缩超时" : "压缩已取消");
    throw new AppError(502, "COMPACT_FAILED", "压缩失败，请检查模型连接和额度后重试");
  } finally {
    unsubscribe();
    signal.removeEventListener("abort", abort);
  }
}
