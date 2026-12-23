import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { SessionEditing } from "../workspace/session-edits.js";

const file = z.string().min(1).max(4096);
const runId = z.string().uuid();
const query = z.strictObject({ path: file, runId: runId.optional() });
const action = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("workspace"), workspaceMode: z.enum(["shared", "isolated"]) }),
  z.strictObject({ action: z.literal("mode"), mode: z.enum(["ask", "smart", "full"]) }),
  z.strictObject({ action: z.literal("decide"), id: z.string().uuid(), allow: z.boolean() }),
  z.strictObject({ action: z.literal("undo"), runId, path: file.optional() }),
]);

export function registerSessionEdits(app: FastifyInstance, prefix: string, owner: (request: FastifyRequest) => SessionEditing) {
  const base = prefix + "/sessions/:id/edits";
  const params = z.object({ id: prefix ? z.string().uuid() : z.string().regex(/^[A-Za-z0-9-]+$/) });
  app.get(base, (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    return owner(request).state(params.parse(request.params).id);
  });
  app.get(base + "/diff", (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const { path, runId } = query.parse(request.query);
    return owner(request).diff(params.parse(request.params).id, path, runId);
  });
  app.post(base, (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    return owner(request).act(params.parse(request.params).id, action.parse(request.body));
  });
}
