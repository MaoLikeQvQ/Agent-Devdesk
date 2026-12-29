import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { AppError } from "../domain/domain.js";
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
  const control = z.strictObject({ planId: runId, version: z.number().int().positive(), operationId: runId,
    action: z.enum(["pause", "resume", "stop", "approve", "deny", "retry"]), step: z.string().regex(/^[A-Z]\d?$/).optional() });
  function current(request: FastifyRequest) {
    if (!prefix && (!request.projectLease || request.projectLease.runtimeId !== (request.query as { runtimeId?: string }).runtimeId))
      throw new AppError(409, "PROJECT_NOT_RUNNING", "项目实例已变化，请重新打开会话");
    return owner(request);
  }
  const plans = (request: FastifyRequest) => current(request).plans;
  const workspace = z.strictObject({ runtimeId: z.string().optional() });
  const patch = workspace.extend({ path: file, layer: z.enum(["staged", "unstaged"]),
    branch: z.string().max(4096), head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})?$/) });
  app.get(base + "/git", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    workspace.parse(request.query);
    const session = params.parse(request.params).id;
    return { workspace: await current(request).gitView(session, request.signal) };
  });
  app.get(base + "/git/diff", (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const { path, layer, branch, head } = patch.parse(request.query);
    return current(request).gitDiff(params.parse(request.params).id, path, layer, branch || null, head || null, request.signal);
  });
  app.get(base + "/plans", (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    return plans(request).list(params.parse(request.params).id);
  });
  app.post(base + "/plans", (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    return plans(request).control(params.parse(request.params).id, control.parse(request.body));
  });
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
