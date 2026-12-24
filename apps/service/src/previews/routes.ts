import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError } from "../domain/domain.js";
import type { Workflow } from "../workflow/workflow.js";
import { generate, history, initializeVersions, selectVersion } from "./prototypes.js";
import { previewRuntime } from "./runtime.js";

const path = z.object({ id: z.string().uuid() });
const actions = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("stop") }),
  z.strictObject({
    action: z.enum(["start", "restart"]), command: z.string().trim().min(1).max(2048).regex(/^[^\0]+$/),
    sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
  }),
]);

export function registerPreviewRoutes(app: FastifyInstance, workflow: Workflow) {
  const { store, data } = workflow;
  initializeVersions(store);
  const runtime = previewRuntime(store, data);
  app.put("/api/projects/:id/preview/authorization", request => {
    const { id } = path.parse(request.params);
    store.project(id);
    const { command } = z.strictObject({
      command: z.string().trim().min(1).max(2048).regex(/^[^\0]+$/).nullable(),
    }).parse(request.body);
    return runtime.authorize("projects" + id, command);
  });
  const jobs = new Map<string, AbortController>();
  app.addHook("preClose", async () => {
    for (const job of jobs.values()) job.abort();
    await runtime.close();
  });
  for (const kind of ["projects", "tasks"] as const) {
    const route = "/api/" + kind + "/:id/preview";
    app.get(route, request => {
      const { id } = path.parse(request.params);
      if (kind === "projects") store.project(id);
      else store.task(id);
      return runtime.status(kind + id);
    });
    app.post(route, async request => {
      const { id } = path.parse(request.params);
      const input = actions.parse(request.body);
      const key = kind + id;
      if (input.action === "stop") {
        await runtime.stop(key);
        return runtime.status(key);
      }
      const task = kind === "tasks" ? store.task(id) : undefined;
      if (task?.workspaceMode === "shared") throw new AppError(409, "SHARED_PREVIEW", "共享任务请从项目启动预览");
      if (task) {
        const checks = store.checks(id).filter(check => check.sha === task.candidateSha &&
          check.verificationId === task.verificationId && check.revision === task.revision);
        if (!["ready", "delivered"].includes(task.status) || workflow.isActive(id) || !task.verificationId ||
          !input.sha || input.sha !== task.candidateSha || !["test", "browser", "review"].every(type =>
            checks.findLast(item => item.kind === type)?.success)) {
          throw new AppError(409, "PREVIEW_UNVERIFIED", "请核对当前提交与最新验收结果后再启动预览");
        }
      } else if (input.sha) throw new AppError(400, "PREVIEW_VERSION", "项目运行不接受提交参数");
      const valid = task ? () => {
        const current = store.task(id);
        return ["ready", "delivered"].includes(current.status) && current.candidateSha === task.candidateSha &&
          current.verificationId === task.verificationId && current.revision === task.revision &&
          current.goalVersion === task.goalVersion;
      } : undefined;
      if (input.action === "restart") {
        await runtime.stop(key);
        if (valid && !valid()) throw new AppError(409, "PREVIEW_CHANGED", "任务版本已更新");
      }
      return runtime.start({ key, cwd: store.project(task?.projectId ?? id).path, command: input.command, sha: input.sha, valid });
    });
  }

  const versions = "/api/sessions/:id/prototypes";
  app.get(versions, request => history(store, path.parse(request.params).id));
  app.post(versions + "/select", request => {
    const { id } = path.parse(request.params);
    const { selected } = z.strictObject({ selected: z.string().uuid().nullable() }).parse(request.body);
    if (workflow.discussions.busySessionIds().includes(id) || store.mainDetail(id).proposal) {
      throw new AppError(409, "PROTOTYPE_LOCKED", "请等待讨论结束并退回待审提案后，再更换原型");
    }
    return selectVersion(store, id, selected);
  });
  app.post(versions, async (request, reply) => {
    const { id } = path.parse(request.params);
    const input = z.strictObject({ prompt: z.string().trim().min(1).max(4000), baseId: z.string().uuid().optional() }).parse(request.body);
    if (jobs.has(id)) throw new AppError(409, "PROTOTYPE_BUSY", "该会话正在生成原型");
    const controller = new AbortController();
    const cancel = () => controller.abort();
    reply.raw.once("close", cancel);
    jobs.set(id, controller);
    try {
      return await generate(store, data, id, input.prompt, input.baseId,
        AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]), workflow.prototypeAgent);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(502, "PROTOTYPE_FAILED", "原型生成失败或已超时，请检查模型连接后重试");
    } finally {
      jobs.delete(id);
      reply.raw.off("close", cancel);
    }
  });

  return {
    revoke: (id: string) => runtime.authorize("projects" + id, null),
    generating: (sessionId: string) => jobs.has(sessionId),
    active: (kind: "projects" | "tasks", id: string) => !["stopped", "failed"].includes(runtime.status(kind + id).state),
  };
}
