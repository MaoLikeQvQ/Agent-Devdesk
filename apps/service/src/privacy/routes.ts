import type { RequestLogs } from "./request-logs.js";
import { createHash, randomUUID } from "node:crypto";
import type { Usage } from "@earendil-works/pi-ai";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { PrivacyScope, PrivacyPreview } from "@agent-devdesk/contracts";
import { AppError, type ModelSettings } from "../domain/domain.js";
import { NerWorker } from "./ner-worker.js";
import { prepare, renderDraft, restoreDraft, type Prepared } from "./session.js";
import { analyzeCopy, destination } from "./outbound.js";

const identity = z.string().min(1).max(160);
const scopeSchema = z.strictObject({ projectId: identity.nullable(), sessionId: identity, runtimeId: identity.optional() });
const previewSchema = z.strictObject({
  scope: scopeSchema, source: z.enum(["chat", "attachment", "env"]),
  manualMasks: z.array(z.string().min(1).max(240)).max(20).optional(),
  text: z.string().min(1).max(32_000), localOnlyTerms: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
});
const ticketSchema = z.strictObject({ scope: scopeSchema, decisionId: z.string().uuid() });
type Binding = {
  model?: ModelSettings;
  keys: string[];
  revision?: number;
  recordUsage?: (id: string, usage: Usage) => void;
};
type Ticket = {
  scope: string;
  fingerprint: string;
  preview: Prepared;
  expires: number;
  controller?: AbortController;
  draft?: string;
};

function stale() {
  return new AppError(409, "PRIVACY_EXPIRED", "预览已失效或模型连接已变更，请重新检查");
}

function fingerprint({ model, revision, keys }: Binding) {
  return createHash("sha256").update(JSON.stringify([model, revision, keys])).digest("hex");
}

export function registerPrivacyRoutes(app: FastifyInstance, resolve: (scope: PrivacyScope) => Binding, logs?: RequestLogs) {
  const worker = new NerWorker();
  const tickets = new Map<string, Ticket>();
  function clear(id: string) {
    const ticket = tickets.get(id);
    tickets.delete(id);
    ticket?.controller?.abort();
    ticket?.preview.values.clear();
  }
  const timer = setInterval(() => {
    for (const [id, item] of tickets) if (item.expires <= Date.now()) clear(id);
  }, 30_000).unref();
  app.addHook("onClose", async () => {
    worker.close();
    clearInterval(timer);
    for (const id of tickets.keys()) clear(id);
  });
  function access(scope: PrivacyScope) {
    try { return resolve(scope); }
    catch { throw stale(); }
  }

  app.post("/api/privacy/preview", async (request, reply): Promise<PrivacyPreview> => {
    const input = previewSchema.parse(request.body);
    const binding = access(input.scope);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    reply.raw.once("close", cancel);
    const prepared = await prepare(worker, input, binding.keys, controller.signal)
      .finally(() => reply.raw.off("close", cancel));
    const { values, ...preview } = prepared;
    if (controller.signal.aborted || fingerprint(access(input.scope)) !== fingerprint(binding)) throw stale();
    if (preview.action === "block") return preview;
    const target = destination(binding.model);
    if (!target) return preview;
    const decisionId = randomUUID();
    if (tickets.size >= 64) throw new AppError(429, "PRIVACY_BUSY", "临时预览过多，请先关闭其他预览");
    tickets.set(decisionId, {
      scope: JSON.stringify(input.scope), fingerprint: fingerprint(binding), preview: { ...preview, values },
      expires: Date.now() + 30 * 60_000,
    });
    return { ...preview, decisionId, target };
  });

  function lookup(body: unknown) {
    const { scope, decisionId } = ticketSchema.parse(body);
    const ticket = tickets.get(decisionId);
    if (!ticket || ticket.scope !== JSON.stringify(scope)) throw stale();
    const current = () => {
      const binding = access(scope);
      if (tickets.get(decisionId) !== ticket || ticket.expires <= Date.now() ||
          fingerprint(binding) !== ticket.fingerprint || !binding.model) {
        clear(decisionId);
        throw stale();
      }
      return binding;
    };
    return { ticket, decisionId, current };
  }

  app.post("/api/privacy/cancel", async request => {
    const { decisionId } = lookup(request.body);
    clear(decisionId);
    return { ok: true };
  });
  app.post("/api/privacy/analyze", async (request, reply) => {
    const { ticket, decisionId, current } = lookup(request.body);
    if (ticket.controller || !ticket.preview.safeText) throw stale();
    const binding = current();
    const controller = ticket.controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
    const cancel = () => clear(decisionId);
    reply.raw.once("close", cancel);
    try {
      const answer = await analyzeCopy(binding.model!, ticket.preview.safeText, signal, current, logs);
      signal.throwIfAborted();
      const active = current();
      const { input, output, cacheRead, cacheWrite } = answer.usage;
      if ([input, output, cacheRead, cacheWrite].every(n => Number.isSafeInteger(n) && n >= 0) &&
          input + output + cacheRead + cacheWrite > 0) active.recordUsage?.(randomUUID(), answer.usage);
      const result = renderDraft(ticket.preview, answer.text, active.keys);
      if (result.canRestore) ticket.draft = result.text;
      else clear(decisionId);
      return result;
    } catch {
      clear(decisionId);
      throw new AppError(502, "PRIVACY_ANALYSIS_FAILED", "未取得可安全展示的结果，请检查模型连接并重新预览");
    } finally {
      reply.raw.off("close", cancel);
    }
  });
  app.post("/api/privacy/restore", async request => {
    const { ticket, decisionId, current } = lookup(request.body);
    current();
    if (!ticket.draft) throw stale();
    const text = restoreDraft(ticket.preview, ticket.draft);
    clear(decisionId);
    return { text };
  });
}
