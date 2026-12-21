import { isSplitSummary, quoteRequest } from "../agent/model-usage.js";
import { managedModelApi } from "./model-runtime.js";
import { createHash } from "node:crypto";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ProjectModelUsage, ModelUsageTotals } from "@agent-devdesk/contracts/engine/model-usage.js";
import type { Store } from "./store.js";
import type { ModelConfiguration } from "./model-settings.js";

export interface UsageIdentity { provider: string; modelId: string; api: string; baseUrl: string }
export function usageIdentity(identity: UsageIdentity): string {
  return createHash("sha256").update(JSON.stringify([identity.provider, identity.modelId, identity.api, identity.baseUrl])).digest("hex");
}
interface UsageRecord extends UsageIdentity { splitSummary?: boolean; sessionId: string; entryId: string; executionId: string; taskId: string | null; input: number; output: number; cacheRead: number; cacheWrite: number }

// The unique SDK session/entry pair is the durable idempotency boundary.
export function recordModelUsage(store: Store, record: UsageRecord) {
  // Price each request before aggregation. Later model changes must not reprice history.
  const { usd, longContext } = quoteRequest(record, record);
  return store.raw.prepare(`INSERT OR IGNORE INTO project_model_usage
    (sessionId, entryId, executionId, taskId, identity, provider, modelId, input, output, cacheRead, cacheWrite, estimatedUsd, longContext)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(record.sessionId, record.entryId, record.executionId, record.taskId,
      usageIdentity(record), record.provider, record.modelId, record.input, record.output, record.cacheRead, record.cacheWrite,
      usd, longContext === null ? null : Number(longContext));
}

export class ProjectUsageCollector {
  private baseline: Set<string>;
  private switches = new Map<string, UsageIdentity>();
  constructor(private store: Store, private executionId: string, private taskId: string | null,
    private identity: UsageIdentity, private session: { getEntries(): SessionEntry[]; getSessionId(): string }) {
    this.baseline = new Set(session.getEntries().map(entry => entry.id));
  }
  // Called synchronously when the SDK appends a model_change. The entry only
  // contains provider/id; the live model is needed to capture its endpoint.
  modelChanged(entryId: string, identity: UsageIdentity) {
    this.switches.set(entryId, identity);
  }
  sample() {
    let added = 0;
    const entries = this.session.getEntries();
    const insert = this.store.raw.transaction(() => {
      let active: UsageIdentity | undefined = this.identity;
      for (const entry of entries) {
        if (this.baseline.has(entry.id)) continue;
        if (entry.type === "model_change") {
          const observed = this.switches.get(entry.id);
          active = observed?.provider === entry.provider && observed.modelId === entry.modelId ? observed : undefined;
          continue;
        }
        const message = entry.type === "message" && entry.message.role === "assistant" ? entry.message : undefined;
        // Native SDK compaction uses the current session model; hook-provided
        // summaries and tool results have no reliably attributable identity.
        const nativeSummary = (entry.type === "compaction" || entry.type === "branch_summary") && !entry.fromHook;
        const usage = message?.usage ?? (entry.type === "usage" || nativeSummary ? entry.usage : undefined);
        const provider = message?.provider ?? (entry.type === "usage" ? entry.provider : nativeSummary ? active?.provider : undefined);
        const model = message?.model ?? (entry.type === "usage" ? entry.model : nativeSummary ? active?.modelId : undefined);
        // A transcript model_change does not contain an endpoint. Never infer one
        // from a later configuration or from an unrelated nested call.
        if (!usage || !active || provider !== active.provider || model !== active.modelId) continue;
        const values = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
        if (!values.every(n => Number.isFinite(n) && n >= 0) || !values.some(n => n > 0)) continue;
        const saved = recordModelUsage(this.store, { ...active, splitSummary: isSplitSummary(entry), sessionId: this.session.getSessionId(), entryId: entry.id,
          executionId: this.executionId, taskId: this.taskId, input: usage.input, output: usage.output,
          cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite });
        if (saved.changes) added += values.reduce((total, count) => total + count, 0);
      }
    });
    insert();
    return added;
  }
}

type Aggregate = {
  input: number; output: number; cacheRead: number; cacheWrite: number;
  estimatedUsd: number | null; longContextRequests: number | null; unpricedTokens: number;
};
// Project usage rows use the SDK transcript id. Resolve the visible chat
// through its executions so TaskLead totals never include a Worker's calls.
export function sessionModelUsage(store: Store, sessionId: string) {
  const row = store.raw.prepare(`SELECT SUM(u.input) input, SUM(u.output) output,
    SUM(u.cacheRead) cacheRead, SUM(u.cacheWrite) cacheWrite,
    CASE WHEN COUNT(u.estimatedUsd) = COUNT(*) THEN SUM(u.estimatedUsd) END estimatedUsd,
    SUM(u.longContext) longContextRequests
    FROM project_model_usage u JOIN executions e ON u.executionId = e.id
    WHERE e.sessionId = ? AND (e.role != 'worker' OR e.taskId IS NULL) HAVING COUNT(*) > 0`).get(sessionId) as Omit<Aggregate, "unpricedTokens"> | undefined;
  if (!row) return;
  const { input, output, cacheRead, cacheWrite, estimatedUsd, longContextRequests } = row;
  return {
    tokens: { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite },
    estimatedUsd, longContextRequests,
  };
}

function emptyAggregate(): Aggregate {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, estimatedUsd: null, longContextRequests: null, unpricedTokens: 0 };
}
function totals(row: Aggregate): ModelUsageTotals {
  const input = row.input + row.cacheRead + row.cacheWrite;
  return { total: input + row.output, cacheRead: row.cacheRead, cacheWrite: row.cacheWrite,
    ...(row.longContextRequests === null ? {} : {
      longContextRequests: row.longContextRequests, estimatedUsd: row.estimatedUsd, unpricedTokens: row.unpricedTokens,
    }),
    hitRate: input ? row.cacheRead * 100 / input : null };
}
export function projectModelUsage(store: Store, config: ModelConfiguration | null): ProjectModelUsage {
  const current = new Set(config?.models.map(model => usageIdentity({ provider: `pidone-${model.id}`, modelId: model.modelId,
    api: managedModelApi(model), baseUrl: model.baseUrl })) ?? []);
  const rows = store.raw.prepare(`SELECT u.identity, u.provider, u.modelId, u.taskId, t.title,
    SUM(u.input) input, SUM(u.output) output, SUM(u.cacheRead) cacheRead, SUM(u.cacheWrite) cacheWrite,
    SUM(u.estimatedUsd) estimatedUsd, SUM(u.longContext) longContextRequests,
    SUM(CASE WHEN u.estimatedUsd IS NULL THEN u.input + u.output + u.cacheRead + u.cacheWrite ELSE 0 END) unpricedTokens
    FROM project_model_usage u LEFT JOIN tasks t ON t.id = u.taskId
    WHERE u.taskId IS NULL OR t.id IS NOT NULL GROUP BY u.identity, u.taskId`).all() as (Aggregate & { identity: string; provider: string; modelId: string; taskId: string | null; title: string | null })[];
  const grouped = new Map<string, { row: ProjectModelUsage["models"][number]; sum: Aggregate }>();
  for (const item of rows) {
    let group = grouped.get(item.identity);
    if (!group) {
      group = { row: { id: item.identity, modelId: item.modelId, connection: `${item.provider} · ${item.identity.slice(0, 8)}`,
        historical: config !== null && item.provider.startsWith("pidone-") && !current.has(item.identity),
        usage: totals(emptyAggregate()), tasks: [], main: null },
        sum: emptyAggregate() };
      grouped.set(item.identity, group);
    }
    for (const key of ["input", "output", "cacheRead", "cacheWrite", "unpricedTokens"] as const) group.sum[key] += item[key];
    for (const key of ["estimatedUsd", "longContextRequests"] as const) {
      if (item[key] !== null) group.sum[key] = (group.sum[key] ?? 0) + item[key];
    }
    if (item.taskId) group.row.tasks.push({ id: item.taskId, title: item.title!, usage: totals(item) });
    else group.row.main = totals(item);
  }
  const models = [...grouped.values()].map(({ row, sum }) => { row.usage = totals(sum); row.tasks.sort((a, b) => b.usage.total - a.usage.total); return row; });
  models.sort((a, b) => b.usage.total - a.usage.total);
  return { total: models.length ? models.reduce((sum, row) => sum + row.usage.total, 0) : null, models };
}
