import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  knowledgeSettingsSchema,
  knowledgeMutationSchema,
  knowledgeDocumentSchema,
  knowledgeSearchSchema,
  workReviewSchema,
} from "@agent-devdesk/contracts/engine/knowledge.js";
import { AppError } from "./store.js";
import type { KnowledgeService } from "./knowledge.js";
import { projectRuntime } from "./project-request.js";

export function registerKnowledgeRoutes(app: FastifyInstance, workspace?: (id: string | null) => KnowledgeService) {
  const scope = (request: import("fastify").FastifyRequest) => {
    const { scope } = z.object({ scope: z.union([z.literal("ungrouped"), z.string().uuid()]) }).parse(request.params);
    return scope === "ungrouped" ? null : scope;
  };
  const service = (request: import("fastify").FastifyRequest) =>
    workspace ? workspace(scope(request)) : projectRuntime(request).knowledge;
  const restricted = () => new AppError(400, "UNGROUPED_KNOWLEDGE", "未分组知识仅用于主会话，不关联项目文件或任务");
  app.get("/knowledge/status", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return service(request).status();
  });
  app.post("/knowledge/search", async (request) =>
    service(request).search(knowledgeSearchSchema.parse(request.body)),
  );
  app.post("/knowledge/detail", async (request) => {
    const { id, version } = z.strictObject({ id: z.string().max(160), version: z.number().int() }).parse(request.body);
    return service(request).detail(id, version);
  });
  app.post("/knowledge/ask", async (request, reply) => {
    const query = knowledgeSearchSchema.parse(request.body);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const release = request.projectLease?.onStop(cancel);
    reply.raw.once("close", cancel);
    try {
      return await service(request).ask(query, controller.signal);
    } finally {
      release?.();
      reply.raw.off("close", cancel);
    }
  });
  app.post("/knowledge/settings", async (request) => {
    const knowledge = service(request);
    const settings = knowledgeSettingsSchema.parse(request.body);
    if (workspace && !scope(request) && (settings.shareChecks || settings.reviewWork)) throw restricted();
    knowledge.configure(settings);
    return knowledge.status();
  });
  app.post("/knowledge/review", async (request, reply) => {
    if (workspace && !scope(request)) throw restricted();
    const input = workReviewSchema.parse(request.body);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const release = request.projectLease?.onStop(cancel);
    reply.raw.once("close", cancel);
    try {
      return await service(request).review(workspace ? "workspace" : "engine", input, controller.signal);
    } finally {
      release?.();
      reply.raw.off("close", cancel);
    }
  });
  app.post("/knowledge/documents", async (request) => {
    const knowledge = service(request);
    if (workspace && !scope(request)) throw restricted();
    knowledge.documents.sync(knowledgeDocumentSchema.parse(request.body));
    return knowledge.status();
  });
  app.post("/knowledge/manage", async (request) => {
    const knowledge = service(request);
    const input = knowledgeMutationSchema.parse(request.body);
    if (workspace && !scope(request) && "roles" in input && input.roles.some(role => role !== "main")) throw restricted();
    knowledge.manage(input);
    return knowledge.status();
  });
  app.post("/knowledge/retry", async (request) => {
    const knowledge = service(request);
    knowledge.learning.retry();
    return knowledge.status();
  });
}
