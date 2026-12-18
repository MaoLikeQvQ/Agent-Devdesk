import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  knowledgeSettingsSchema,
  knowledgeMutationSchema,
  knowledgeDocumentSchema,
  knowledgeSearchSchema,
} from "@agent-devdesk/contracts/engine/knowledge.js";
import { projectLease, projectRuntime } from "./project-request.js";

export function registerKnowledgeRoutes(app: FastifyInstance) {
  app.get("/knowledge/status", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return projectRuntime(request).knowledge.status();
  });
  app.post("/knowledge/search", async (request) =>
    projectRuntime(request).knowledge.search(knowledgeSearchSchema.parse(request.body)),
  );
  app.post("/knowledge/detail", async (request) => {
    const { id, version } = z.strictObject({ id: z.string().max(160), version: z.number().int() }).parse(request.body);
    return projectRuntime(request).knowledge.detail(id, version);
  });
  app.post("/knowledge/ask", async (request, reply) => {
    const query = knowledgeSearchSchema.parse(request.body);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const lease = projectLease(request);
    const release = lease.onStop(cancel);
    reply.raw.once("close", cancel);
    try {
      return await lease.runtime.knowledge.ask(query, controller.signal);
    } finally {
      release();
      reply.raw.off("close", cancel);
    }
  });
  app.post("/knowledge/settings", async (request) => {
    const knowledge = projectRuntime(request).knowledge;
    knowledge.configure(knowledgeSettingsSchema.parse(request.body));
    return knowledge.status();
  });
  app.post("/knowledge/documents", async (request) => {
    const knowledge = projectRuntime(request).knowledge;
    knowledge.documents.sync(knowledgeDocumentSchema.parse(request.body));
    return knowledge.status();
  });
  app.post("/knowledge/manage", async (request) => {
    const knowledge = projectRuntime(request).knowledge;
    knowledge.manage(knowledgeMutationSchema.parse(request.body));
    return knowledge.status();
  });
  app.post("/knowledge/retry", async (request) => {
    const knowledge = projectRuntime(request).knowledge;
    knowledge.learning.retry();
    return knowledge.status();
  });
}
