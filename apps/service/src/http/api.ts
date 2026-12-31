import { sharedChanges, sharedDiff, sharedFile, undoShared } from "../workspace/shared-task.js";
import { registerLocalCommands } from "./local-commands.js";
import { registerSessionEdits } from "./session-edits.js";
import { discussionCandidates } from "../workflow/discussion-references.js";
import { MainMessageInput, MessageInput, messageBodyLimit, prepareAttachments } from "../domain/attachments.js";
import { taskChanges, taskFileDiff } from "../workspace/task-changes.js";
import type { MainLive } from "@agent-devdesk/contracts";
import { requestDeliveryChanges } from "../workflow/delivery-feedback.js";
import { readMaterial } from "../workflow/delivery-materials.js";
import { targetHead } from "../workflow/delivery.js";
import { registerPreviewRoutes } from "../previews/routes.js";
import { registerResourceRoutes } from "../resources/resources.js";
import { changeTaskTrash } from "../workflow/task-trash.js";
import { changeGoal } from "../workflow/goals.js";
import { migrateShared } from "../workflow/shared-proposal.js";
import { inspectExternalReview } from "../workflow/external-review.js";
import { registerRoleRoutes } from "./roles.js";
import Fastify from "fastify";
import { registerProjectEngine } from "./engine.js";
import { isSandboxedPrototypeRead } from "../engine/prototype-routes.js";
import { createReadStream, existsSync, lstatSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Socket } from "node:net";
import type { Writable } from "node:stream";
import { ZodError, z } from "zod";
import { activeStates, AppError, errorMessage, ModelInput, RoleConfig, TaskInput } from "../domain/domain.js";
import { projectFolder, projectFolders } from "../workspace/project-folders.js";
import { git, run } from "../workspace/commands.js";
import { readText, saveText, within } from "../workspace/files.js";
import type { TaskEvent } from "../domain/domain.js";
import type { Workflow } from "../workflow/workflow.js";
import { probeModel } from "../agent/model-runtime.js";
import { collectTaskSessionStats } from "../agent/session-stats.js";
import { browserAvailability } from "../verification/browser-runtime.js";

const require = createRequire(import.meta.url);
const localOrigin = new Set(["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost", "http://127.0.0.1:1420", "http://localhost:1420"]);
const Id = z.string().uuid();
const TaskPath = z.object({ id: Id });
const TaskConfig = TaskInput.pick({ testCommand: true, previewCommand: true, browserSteps: true });
function checkGoal(task: { goalVersion?: number }, expected = 1) {
  if ((task.goalVersion ?? 1) !== expected) throw new AppError(409, "GOAL_CHANGED", "任务目标已更新，请核对新版本");
}
const TaskTrashBody = z.strictObject({
  action: z.enum(["trash", "restore", "purge"]),
  targets: z.array(z.strictObject({
    id: Id, goalVersion: z.number().int().positive(), deletedAt: z.string().min(1).max(64).optional(),
  })).min(1),
  confirmed: z.boolean().optional(),
});
const Sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const GoalGuard = z.object({ goalVersion: z.number().int().positive().optional() });
const ActionBody = GoalGuard.extend({
  action: z.enum(["plan", "approve", "verify", "merge", "cancel", "resume", "repair", "refresh"]),
  verificationId: Id.optional(), revision: z.number().int().optional(), candidateSha: Sha.optional(), targetSha: Sha.optional(),
});

function hasToken(given: string | undefined, expected: string) {
  const one = Buffer.from(given ?? "");
  const two = Buffer.from("Bearer " + expected);
  return one.byteLength === two.byteLength && timingSafeEqual(one, two);
}

export function createApi(workflow: Workflow, token?: string, logger: false | Writable = false, requireGit?: () => Promise<void>) {
  const { store, data } = workflow;
  const app = Fastify({ logger: logger ? { level: "info", stream: logger } : false, bodyLimit: 1024 * 1024 });
  // Aborting a long poll can open a replacement TCP connection with no first request.
  // Node's idle HTTP connection cleanup does not include these sockets.
  const awaitingRequest = new Set<Socket>();
  let stopping = false;
  app.server.on("connection", socket => {
    if (stopping) return socket.destroy();
    awaitingRequest.add(socket);
    socket.once("close", () => awaitingRequest.delete(socket));
  });
  app.server.on("request", request => awaitingRequest.delete(request.socket));
  const clients = new Set<(event: TaskEvent) => void>();
  store.emit = event => {
    clients.forEach(send => send(event));
    if (event.kind === "task.created" || (event.kind === "task.status_changed" &&
        (event.data as { status?: string } | undefined)?.status === "delivered")) {
      // Deliveries can be inside a larger transaction. Learning only reads
      // committed events and must not affect delivery or its response.
      queueMicrotask(() => {
        if (!store.db.open || !store.wakeWorkspaceLearning) return;
        try {
          const task = store.task(event.taskId);
          store.wakeWorkspaceLearning(task.projectId);
        } catch { /* The durable cursor resumes on the next project open. */ }
      });
    }
  };
  app.addHook("onRequest", (request, reply, done) => {
    const host = request.headers.host ?? "";
    const origin = request.headers.origin;
    if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(host)) return done(new AppError(403, "HOST", "该服务仅接受本机请求"));
    if (origin && !localOrigin.has(origin) && !(origin === "null" && isSandboxedPrototypeRead(request))) return done(new AppError(403, "ORIGIN", "未授权的窗口来源"));
    if (origin) reply.header("Access-Control-Allow-Origin", origin).header("Vary", "Origin")
      .header("Access-Control-Expose-Headers", "Content-Disposition, X-Log-Capture-Incomplete");
    reply.header("Cache-Control", "no-store");
    if (request.method === "OPTIONS") {
      return reply.header("Access-Control-Allow-Headers", "authorization, content-type, last-event-id")
        .header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS").code(204).send();
    }
    if (token && request.url !== "/api/health" && !hasToken(request.headers.authorization, token)) {
      return done(new AppError(401, "AUTH", "桌面服务连接已失效，请重新打开窗口"));
    }
    done();
  });
  app.setErrorHandler((error, request, reply) => {
    if ((error as { statusCode?: number }).statusCode === 413) return reply.code(413).send({ message: "请求内容过大" });
    if (error instanceof AppError) return reply.code(error.status).send({ code: error.code, error: error.message, message: error.message });
    if (error instanceof ZodError) {
      const message = "输入格式无效：" + (error.issues[0]?.message ?? "请检查填写内容");
      return reply.code(400).send({ code: "INVALID", error: message, message });
    }
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return reply.code(404).send({ code: "NOT_FOUND", error: "找不到指定项目、文件或可执行程序", message: "找不到指定项目、文件或可执行程序" });
    }
    request.log.error({ error: errorMessage(error) }, "request failed");
    return reply.code(500).send({ code: "INTERNAL", error: "服务无法完成操作", message: "服务无法完成操作" });
  });

  workflow.updates?.bind(app, () => workflow.hasUpdateActivity || projectEngine.hasUpdateActivity);
  const previews = registerPreviewRoutes(app, workflow);
  const projectEngine = registerProjectEngine(app, workflow, previews, localOrigin, requireGit, !!token);
  registerResourceRoutes(app, store, data);
  app.get("/api/health", () => ({ ok: true }));
  app.get("/api/snapshot", () => {
    const awaitingAnswerTaskIds = store.awaitingAnswerTaskIds();
    const projects = store.projects();
    const sessions = store.sessions();
    const recentSessions = [...store.recentSessions(sessions), ...projectEngine.recentSessions(projects)]
      .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt) || a.id.localeCompare(b.id));
    return {
      projects, sessions, recentSessions, tasks: store.boardTasks(awaitingAnswerTaskIds),
      skills: store.skills(), roles: store.roles(), model: store.publicModel(),
      busySessionIds: workflow.discussions.busySessionIds(), emptySessionIds: store.emptySessionIds(),
      connections: store.publicConnections(), usage: store.usage.summary(), ...browserAvailability(),
      defaultConnectionId: store.defaultConnectionId(), awaitingAnswerTaskIds,
    };
  });
  const FolderPath = z.string().min(1).max(32_000);
  const engineRoot = join(realpathSync(data), "engine");
  app.get("/api/project-folders", request =>
    projectFolders(z.object({ path: FolderPath.optional() }).parse(request.query).path, engineRoot));
  app.post("/api/project-folders/inspect", request => projectFolder(z.object({ path: FolderPath }).parse(request.body).path, engineRoot));
  app.post("/api/projects", async request => {
    const { path, name } = z.object({ path: FolderPath, name: z.string().trim().max(120).optional() }).parse(request.body);
    const project = await workflow.registerProject(path, name || undefined);
    const release = workflow.updates?.enter();
    void store.externalSkills.refresh(project).catch(() => app.log.warn("项目技能发现未完成，请在设置中刷新")).finally(release);
    return project;
  });
  app.post("/api/projects/:id/remove", async request => {
    const { id } = TaskPath.parse(request.params);
    const assertInactive = () => {
      projectEngine.terminals.assertIdle(id);
      workflow.capabilities?.media.assertIdle(id);
      const busy = new Set(workflow.discussions.busySessionIds());
      if (store.sessions(id).some(session => busy.has(session.id) || previews.generating(session.id))) {
        throw new AppError(409, "PROJECT_BUSY", "请等待会话或原型生成结束后再移除项目");
      }
      const tasks = store.tasks(id);
      if (tasks.some(task => activeStates.has(task.status) || workflow.isActive(task.id) || workflow.isConsulting(task.id))) {
        throw new AppError(409, "PROJECT_BUSY", "请先停止正在执行的任务或咨询，再移除项目");
      }
      if (previews.active("projects", id) || tasks.some(task => previews.active("tasks", task.id))) {
        throw new AppError(409, "PROJECT_BUSY", "请先停止项目和任务的预览，再移除项目");
      }
    };
    assertInactive();
    await workflow.unloadProject(id);
    assertInactive();
    projectEngine.releaseMemories(id);
    store.removeProject(id);
    previews.revoke(id);
    return { ok: true };
  });
  app.post("/api/projects/:id/sessions", request => store.createSession(TaskPath.parse(request.params).id));
  app.post("/api/sessions", request => {
    z.strictObject({}).parse(request.body ?? {});
    return store.createSession(null);
  });
  app.put("/api/sessions/:id/archive", async request => {
    const { archived } = z.strictObject({ archived: z.boolean() }).parse(request.body);
    const session = store.setSessionArchived(TaskPath.parse(request.params).id, archived);
    if (archived) {
      workflow.discussions.edits.finish(session.id, "stopped");
      await workflow.releaseMain(session.projectId, session.id);
    }
    return session;
  });
  const { discussions } = workflow;
  registerSessionEdits(app, "/api", () => discussions.edits);
  const liveClients = new Set<(event: MainLive) => void>();
  discussions.emit = event => liveClients.forEach(send => send(event));
  app.get("/api/sessions/:id/candidates", request => {
    const { kind, q } = z.object({ kind: z.enum(["file", "skill"]), q: z.string().max(500).default("") }).parse(request.query);
    return discussionCandidates(store, TaskPath.parse(request.params).id, kind, q);
  });
  app.post("/api/sessions/:id/browser-resume", request => {
    const { handoffId } = z.object({ handoffId: Id }).strict().parse(request.body);
    return discussions.resumeBrowser(TaskPath.parse(request.params).id, handoffId);
  });
  app.post("/api/sessions/:id/queue", { bodyLimit: messageBodyLimit }, async request => {
    const { id } = TaskPath.parse(request.params);
    const { text, attachments, references } = MainMessageInput.parse(request.body);
    return discussions.queue(id, text, await prepareAttachments(attachments), references);
  });
  app.post("/api/sessions/:id/queued", request => {
    const { queueId, action } = z.object({ queueId: Id, action: z.enum(["discard", "resume"]) }).parse(request.body);
    return discussions.queuedAction(TaskPath.parse(request.params).id, queueId, action);
  });
  app.put("/api/sessions/:id/name", request => {
    const { name, nameVersion } = z.object({ name: z.string(), nameVersion: z.number().int().nonnegative() }).strict().parse(request.body);
    return store.renameSession(TaskPath.parse(request.params).id, name, nameVersion);
  });
  app.post("/api/sessions/:id/compact", async (request, reply) => {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    reply.raw.once("close", cancel);
    try {
      return await discussions.compact(TaskPath.parse(request.params).id, controller.signal);
    } finally {
      reply.raw.off("close", cancel);
    }
  });
  registerLocalCommands(app, "/api/sessions", (_, id, traceId) => {
    store.session(Id.parse(id));
    discussions.edits.plans.checkDetail(id, traceId, true);
    return store.localCommands;
  });
  registerLocalCommands(app, "/api/tasks", (_, id) => {
    store.task(Id.parse(id));
    return store.localCommands;
  });
  app.get("/api/sessions/:id", request => discussions.detail(TaskPath.parse(request.params).id));
  const preferences = RoleConfig.pick({ connectionId: true, thinkingLevel: true }).strict();
  app.post("/api/sessions/:id/preferences", request => discussions.setPreferences(TaskPath.parse(request.params).id, preferences.parse(request.body)));
  app.get("/api/attachments/:id", (request, reply) => {
    const { bytes } = store.attachment(TaskPath.parse(request.params).id);
    return reply.type("application/octet-stream").header("Content-Disposition", "attachment")
      .header("X-Content-Type-Options", "nosniff").send(bytes);
  });
  app.post("/api/sessions/:id/messages", { bodyLimit: messageBodyLimit }, async request => {
    const { id } = TaskPath.parse(request.params);
    const { text, attachments, references } = MainMessageInput.parse(request.body);
    return discussions.message(id, text, await prepareAttachments(attachments), references);
  });
  app.post("/api/sessions/:id/plan", request => {
    const { scopeId, draftId } = z.object({ scopeId: Id, draftId: Id.optional() }).parse(request.body);
    return discussions.plan(TaskPath.parse(request.params).id, scopeId, draftId);
  });
  app.post("/api/sessions/:id/confirm", request => {
    const { proposalId, approval, ...checks } = TaskConfig.extend({ proposalId: Id, approval: z.enum(["auto", "human"]).optional() }).strict().parse(request.body);
    return discussions.confirm(TaskPath.parse(request.params).id, proposalId, checks, approval);
  });
  app.post("/api/sessions/:id/reject", request => {
    const { version } = z.object({ version: Id }).parse(request.body);
    return discussions.reject(TaskPath.parse(request.params).id, version);
  });
  app.post("/api/sessions/:id/cancel", request => {
    const { id } = TaskPath.parse(request.params);
    discussions.cancel(id);
    return discussions.detail(id);
  });
  app.get("/api/task-trash", () => store.trashedTasks().sort((a, b) => b.deletedAt.localeCompare(a.deletedAt)));
  app.post("/api/projects/:id/task-trash", request => {
    const { id } = TaskPath.parse(request.params);
    return changeTaskTrash(workflow, id, TaskTrashBody.parse(request.body), taskId => previews.active("tasks", taskId));
  });
  app.post("/api/projects/:id/tasks", request => workflow.createTask(store.project(TaskPath.parse(request.params).id), TaskInput.parse(request.body)));
  app.get("/api/tasks/:id", request => {
    const detail = store.detail(TaskPath.parse(request.params).id);
    const stats = collectTaskSessionStats(store, data, detail);
    if (detail.task.status === "delivered" && workflow.isActive(detail.task.id)) return { ...detail, stats, rechecking: true };
    return { ...detail, stats, deliveryStage: workflow.deliveryStage(detail.task.id) };
  });
  app.get("/api/tasks/:id/delivery", async request => {
    const task = store.task(TaskPath.parse(request.params).id);
    if (task.workspaceMode === "shared") throw new AppError(409, "SHARED_TASK", "共享任务没有待合入分支");
    const targetSha = await targetHead(store, task);
    return { targetSha, targetBranch: task.targetBranch, baseSha: task.baseSha, candidateSha: task.candidateSha, moved: targetSha !== task.baseSha };
  });
  app.post("/api/tasks/:id/request-changes", request => {
    if (store.task(TaskPath.parse(request.params).id).workspaceMode === "shared")
      throw new AppError(409, "SHARED_TASK", "共享任务没有待合入候选");
    const input = z.strictObject({
      source: z.enum(["workbench", "task_chat"]),
      feedback: z.string().max(30000).refine(value => !!value.trim(), "请填写需要修改的内容"),
      revision: z.number().int().nonnegative(), goalVersion: z.number().int().positive(),
      candidateSha: Sha, verificationId: Id,
    }).parse(request.body);
    return requestDeliveryChanges(workflow, TaskPath.parse(request.params).id, input);
  });
  app.get("/api/tasks/:id/external-review", (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    return inspectExternalReview(workflow, TaskPath.parse(request.params).id);
  });
  app.post("/api/tasks/:id/external-review", request => {
    const input = z.strictObject({
      revision: z.number().int().positive(), goalVersion: z.number().int().positive(),
      updatedAt: z.string().min(1).max(64), snapshot: z.string().regex(/^[a-f0-9]{64}$/),
      confirmed: z.literal(true),
    }).parse(request.body);
    return workflow.startExternalReview(TaskPath.parse(request.params).id, input);
  });
  app.post("/api/tasks/:id/migrate-shared", request => {
    const { revision, goalVersion } = z.strictObject({
      revision: z.number().int().positive(), goalVersion: z.number().int().positive(),
    }).parse(request.body);
    return migrateShared(workflow, TaskPath.parse(request.params).id, revision, goalVersion);
  });
  app.post("/api/tasks/:id/actions", request => {
    const { id } = TaskPath.parse(request.params);
    const { action, revision, candidateSha, targetSha, goalVersion, verificationId } = ActionBody.parse(request.body);
    checkGoal(store.task(id), goalVersion);
    return workflow.action(id, action, revision, candidateSha, targetSha, verificationId);
  });
  app.post("/api/tasks/:id/goal", request => {
    const body = TaskInput.pick({ goal: true }).extend({
      version: z.number().int().positive(), revision: z.number().int().nonnegative(),
      candidateSha: Sha.nullable(), updatedAt: z.string().min(1),
    }).strict().parse(request.body);
    return changeGoal(workflow, TaskPath.parse(request.params).id, body);
  });
  app.post("/api/tasks/:id/workers/cancel", request => {
    const { id } = TaskPath.parse(request.params);
    const { workerId, round, goalVersion } = GoalGuard.extend({
      workerId: z.string().min(1).max(160), round: z.number().int().nonnegative(),
    }).parse(request.body);
    checkGoal(store.task(id), goalVersion);
    return workflow.cancelWorker(id, workerId, round);
  });
  app.post("/api/tasks/:id/questions/cancel", request => {
    const { id } = TaskPath.parse(request.params);
    checkGoal(store.task(id), GoalGuard.parse(request.body ?? {}).goalVersion);
    return workflow.cancelConsultation(id);
  });
  app.post("/api/tasks/:id/messages", { bodyLimit: messageBodyLimit }, async request => {
    const { id } = TaskPath.parse(request.params);
    const { text, attachments, questionId, questionOnly, goalVersion } = MessageInput.parse(request.body);
    const prepared = await prepareAttachments(attachments);
    checkGoal(store.task(id), goalVersion);
    return workflow.addMessage(id, text, questionId, prepared, questionOnly);
  });
  app.put("/api/tasks/:id/config", request => {
    const id = TaskPath.parse(request.params).id;
    const task = store.task(id);
    if (workflow.isActive(id) || task.mergeSha || task.status === "delivered" || (task.plan && !task.plan.integration && task.status === "ready")) throw new AppError(409, "NOT_EDITABLE", "当前任务状态不能修改验收配置");
    const config = TaskConfig.extend(GoalGuard.shape).parse(request.body);
    checkGoal(task, config.goalVersion);
    if (task.verification === "non_application" && !config.testCommand) {
      throw new AppError(400, "CHECKS_REQUIRED", "非应用任务需要测试命令");
    }
    if (task.verification === "non_application" && (config.previewCommand || config.browserSteps?.length)) {
      throw new AppError(400, "VERIFICATION_CHANGED", "非应用任务不启用浏览器验收");
    }
    const patch = task.status === "ready" ? { status: "failed" as const, resumeAt: "verify" as const, error: "验收配置已更新，请重新验证" } : {};
    return store.update(id, { mergeIntent: undefined, verificationId: undefined, testCommand: config.testCommand, previewCommand: config.previewCommand, browserSteps: config.browserSteps, ...patch }, "已更新验收配置");
  });

  app.get("/api/tasks/:id/files", async request => {
    const task = store.task(TaskPath.parse(request.params).id);
    if (task.workspaceMode === "shared") return { files: sharedChanges(store, task).map(row => row.path) };
    const cwd = task.worktree ?? store.project(task.projectId).path;
    const listed = await git(cwd, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], undefined, 2_000_000);
    return { files: [...new Set(listed.split("\0").filter(Boolean))].slice(0, 2000) };
  });
  app.get("/api/tasks/:id/file", request => {
    const task = store.task(TaskPath.parse(request.params).id);
    const { path } = z.object({ path: z.string().min(1) }).parse(request.query);
    if (task.workspaceMode === "shared") return sharedFile(store, task, path);
    const { content, version } = readText(task.worktree ?? store.project(task.projectId).path, path);
    return { content, version };
  });
  app.put("/api/tasks/:id/file", request => {
    const task = store.task(TaskPath.parse(request.params).id);
    const { path, content, version, goalVersion } = z.object({
      path: z.string().min(1), content: z.string(), version: z.string().length(64), ...GoalGuard.shape,
    }).parse(request.body);
    checkGoal(task, goalVersion);
    if (task.workspaceMode === "shared") throw new AppError(409, "FILE_READ_ONLY", "共享任务仅展示写入快照，请在项目目录中编辑");
    if (!task.worktree || task.mergeSha || workflow.isActive(task.id) || (task.plan && !task.plan.integration && task.status === "ready") || ["delivered", "review", "planning"].includes(task.status)) {
      throw new AppError(409, "FILE_READ_ONLY", "当前工作区只读，请在任务暂停后编辑");
    }
    const saved = saveText(task.worktree, path, version, content);
    if (task.status === "ready") store.update(task.id, { mergeIntent: undefined, verificationId: undefined, status: "failed", resumeAt: "verify", error: "工作区已修改，请重新验收" });
    store.event(task.id, "file.saved", "已保存 " + path);
    return saved;
  });
  app.post("/api/tasks/:id/undo-shared", request => {
    const task = store.task(TaskPath.parse(request.params).id);
    const { revision, goalVersion, path, undoVersion } = z.strictObject({
      revision: z.number().int().nonnegative(), goalVersion: z.number().int().positive(),
      path: z.string().min(1).max(4096), undoVersion: z.string().regex(/^[a-f0-9]{64}$/),
    }).parse(request.body);
    checkGoal(task, goalVersion);
    if (task.workspaceMode !== "shared" || task.revision !== revision || workflow.isActive(task.id) ||
        workflow.isConsulting(task.id) || store.question(task.id))
      throw new AppError(409, "SHARED_UNDO_UNAVAILABLE", "任务正在运行或已变化，请刷新后再撤回");
    return undoShared({ store, task, data }, path, undoVersion);
  });
  app.get("/api/tasks/:id/changes", async (request, reply) => {
    const task = store.task(TaskPath.parse(request.params).id);
    reply.header("Cache-Control", "private, no-store");
    if (task.workspaceMode === "shared") return sharedChanges(store, task);
    return taskChanges(task, task.worktreeBranch ?? "agent-devdesk/" + task.id, request.signal);
  });
  app.get("/api/tasks/:id/file-diff", async (request, reply) => {
    const task = store.task(TaskPath.parse(request.params).id);
    const { path } = z.strictObject({ path: z.string().min(1).max(4096) }).parse(request.query);
    reply.header("Cache-Control", "private, no-store");
    if (task.workspaceMode === "shared") return sharedDiff(store, task, path);
    return taskFileDiff(task, task.worktreeBranch ?? "agent-devdesk/" + task.id, path, request.signal);
  });
  app.get("/api/tasks/:id/diff", async request => {
    const task = store.task(TaskPath.parse(request.params).id);
    const { candidateSha } = z.object({ candidateSha: Sha.optional() }).parse(request.query);
    if (task.workspaceMode === "shared") {
      if (candidateSha && candidateSha !== task.candidateSha) throw new AppError(409, "STALE_CANDIDATE", "验收版本已变化，请刷新任务");
      return sharedDiff(store, task);
    }
    if (candidateSha) {
      if (candidateSha !== task.candidateSha || !task.baseSha || !Sha.safeParse(task.baseSha).success || !task.worktree)
        throw new AppError(409, "STALE_CANDIDATE", "候选提交已变化，请刷新任务");
      const limit = 2_000_000;
      const diff = await git(task.worktree, ["--no-replace-objects", "diff", "--no-ext-diff", "--no-textconv", "--no-color", task.baseSha, candidateSha, "--"], AbortSignal.timeout(10_000), limit + 1);
      return { diff: diff.slice(-limit), truncated: diff.length >= limit };
    }
    if (!task.worktree || !task.baseSha) return { diff: "" };
    const diff = await git(task.worktree, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", task.baseSha, "--"], undefined, 2_000_000);
    const untracked = await git(task.worktree, ["ls-files", "--others", "--exclude-standard", "-z"], undefined, 120_000);
    const newFiles = [];
    for (const file of untracked.split("\0").filter(Boolean).slice(0, 40)) {
      const { target } = within(task.worktree, file);
      if (lstatSync(target).isSymbolicLink()) continue;
      const patch = await run("git", ["diff", "--no-index", "--no-ext-diff", "--no-color", "--", process.platform === "win32" ? "NUL" : "/dev/null", file], { cwd: task.worktree, outputLimit: 30_000 });
      if (patch.code === 1) newFiles.push(patch.output);
    }
    return { diff: [diff, ...newFiles].filter(Boolean).join("\n") };
  });
  app.get("/api/tasks/:id/reviews/:checkId/materials/:materialId", async (request, reply) => {
    const { id, checkId, materialId } = z.object({
      id: Id, checkId: Id, materialId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    }).parse(request.params);
    const task = store.task(id);
    if (task.workspaceMode === "shared") throw new AppError(404, "NO_MATERIAL", "共享任务没有独立候选材料");
    const check = store.checks(id).find(item => item.id === checkId && item.kind === "review" && item.success);
    const version = check?.delivery;
    if (!check || !version || version.taskId !== id || version.revision !== check.revision ||
        version.candidateSha !== check.sha || version.verificationId !== check.verificationId) {
      throw new AppError(404, "NO_REPORT", "没有这份交付报告");
    }
    const material = version.evidence.flatMap(item => item.kind === "comparison" ? [item.before, item.after]
      : "digest" in item ? [item] : []).find(item => item.id === materialId);
    if (!material) throw new AppError(404, "NO_MATERIAL", "没有这份交付材料");
    const controller = new AbortController();
    const close = () => controller.abort();
    reply.raw.once("close", close);
    try {
      const bytes = await readMaterial({ ...task, worktree: store.project(task.projectId).path }, data, material, controller.signal);
      return reply.header("X-Content-Type-Options", "nosniff").header("Content-Disposition", "attachment")
        .type(material.mimeType).send(bytes);
    } finally { reply.raw.off("close", close); }
  });
  app.get("/api/tasks/:id/evidence/:file", (request, reply) => {
    const { id, file } = z.object({ id: Id, file: z.string().regex(/^[A-Za-z0-9_-]+\.png$/) }).parse(request.params);
    store.task(id);
    const { target } = within(join(data, "evidence", id), file);
    if (realpathSync(target) !== target || !lstatSync(target).isFile()) throw new AppError(404, "NOT_FOUND", "没有这份截图");
    return reply.type("image/png").send(createReadStream(target));
  });

  app.put("/api/settings/default-connection", request => {
    const { connectionId } = z.object({ connectionId: Id.nullable() }).parse(request.body);
    return { connectionId: store.setDefaultConnection(connectionId) };
  });
  app.post("/api/settings/test-connection", async (request, reply) => {
    const { connectionId, apiKey, ...input } = ModelInput.extend({ connectionId: Id.optional() }).parse(request.body);
    const saved = connectionId ? store.connection(connectionId) : store.model();
    const sameEndpoint = input.baseUrl === saved.baseUrl;
    const credential = apiKey ?? (sameEndpoint ? saved.apiKey : "");
    const cancel = new AbortController();
    const onClose = () => cancel.abort();
    reply.raw.once("close", onClose);
    const timeout = AbortSignal.timeout(30_000);
    try {
      const ok = await probeModel({ ...input, pricing: undefined, apiKey: credential }, AbortSignal.any([timeout, cancel.signal]));
      if (!ok) throw new Error("empty model response");
      return { ok: true };
    } catch {
      if (timeout.aborted) throw new AppError(504, "MODEL_TEST_TIMEOUT", "模型连接测试超时，请检查接口后重试");
      throw new AppError(502, "MODEL_TEST_FAILED", "模型没有返回可用回复，请检查协议、接口地址、模型和密钥");
    } finally {
      reply.raw.off("close", onClose);
    }
  });
  app.post("/api/settings/fetch-models", async (request, reply) => {
    const HttpUrl = z.string().trim().url().refine(v => /^https?:\/\//i.test(v), "仅支持 http 或 https 地址");
    const input = z.object({
      connectionId: Id.optional(),
      baseUrl: HttpUrl.optional(),
      modelsUrl: HttpUrl.optional(),
      apiKey: z.string().trim().min(1).optional(),
    }).parse(request.body);
    const saved = input.connectionId ? store.connection(input.connectionId) : store.model();
    const effectiveBaseUrl = (input.baseUrl ?? saved.baseUrl ?? "").trim().replace(/\/+$/, "");
    const sameBase = !input.baseUrl || input.baseUrl.replace(/\/+$/, "") === saved.baseUrl.trim().replace(/\/+$/, "");
    const credential = input.apiKey ?? (sameBase ? saved.apiKey : "");
    const candidates = input.modelsUrl
      ? [input.modelsUrl]
      : effectiveBaseUrl
        ? [`${effectiveBaseUrl}/models?client_version=cpa`, `${effectiveBaseUrl}/models`]
        : [];
    if (!candidates.length) throw new AppError(400, "INVALID", "请先配置接口地址或模型列表请求地址");

    const cancel = new AbortController();
    const onClose = () => cancel.abort();
    reply.raw.once("close", onClose);
    const timeout = AbortSignal.timeout(15_000);
    const signal = AbortSignal.any([timeout, cancel.signal]);
    const headers: Record<string, string> = { Accept: "application/json" };
    if (credential) headers.Authorization = `Bearer ${credential}`;

    let lastStatus = 0;
    try {
      for (const url of candidates) {
        const res = await fetch(url, { method: "GET", headers, signal });
        if (!res.ok) {
          lastStatus = res.status;
          continue;
        }
        return await res.json();
      }
      if (lastStatus === 401 || lastStatus === 403) {
        throw new AppError(401, "MODELS_UNAUTHORIZED", "模型列表接口鉴权失败（HTTP " + lastStatus + "），请检查该连接的接口密钥");
      }
      throw new AppError(502, "MODELS_FETCH_FAILED", lastStatus ? `拉取模型列表失败（HTTP ${lastStatus}）` : "无法拉取模型列表，请检查接口地址");
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (timeout.aborted) throw new AppError(504, "MODELS_FETCH_TIMEOUT", "拉取模型列表超时，请稍后重试");
      throw new AppError(502, "MODELS_FETCH_FAILED", "无法连接模型列表接口，请检查地址与本地服务状态");
    } finally {
      reply.raw.off("close", onClose);
    }
  });
  app.post("/api/settings/model-price", request => {
    const { modelId, hostname } = z.object({ modelId: ModelInput.shape.modelId, hostname: z.string().max(253) }).parse(request.body);
    return store.prices.lookup(modelId, hostname);
  });
  app.get("/api/settings/model", () => store.publicModel());
  app.put("/api/settings/model", request => {
    const model = ModelInput.parse(request.body);
    const previous = store.model();
    const sameConnection = previous.baseUrl === model.baseUrl;
    store.setModel({
      ...model, apiKey: model.apiKey ?? (sameConnection ? previous.apiKey : ""),
      costProtection: model.costProtection ?? (sameConnection ? previous.costProtection : undefined),
      contextWindow: model.contextWindow === undefined && sameConnection && model.modelId === previous.modelId ? previous.contextWindow : model.contextWindow,
      pricing: model.pricing === undefined && sameConnection && model.modelId === previous.modelId ? previous.pricing : model.pricing ?? undefined,
    });
    return store.publicModel();
  });
  const ConnectionInput = ModelInput.extend({ name: z.string().trim().min(1).max(80) });
  app.post("/api/settings/connections", request => {
    const input = ConnectionInput.parse(request.body);
    const { apiKey, ...connection } = store.db.transaction(() => {
      const defaultModel = store.effectiveModel();
      const saved = store.saveConnection({ ...input, id: randomUUID(), apiKey: input.apiKey ?? "", pricing: input.pricing ?? undefined });
      if (!defaultModel.modelId || !defaultModel.baseUrl) store.setDefaultConnection(saved.id);
      return saved;
    })();
    return { ...connection, hasKey: Boolean(apiKey) };
  });
  app.put("/api/settings/connections/:id", request => {
    const id = TaskPath.parse(request.params).id;
    const input = ConnectionInput.parse(request.body);
    const previous = store.connection(id);
    const sameConnection = previous.baseUrl === input.baseUrl;
    const saved = store.saveConnection({
      ...input, id, apiKey: input.apiKey ?? (sameConnection ? previous.apiKey : ""),
      costProtection: input.costProtection ?? (sameConnection ? previous.costProtection : undefined),
      contextWindow: input.contextWindow === undefined && sameConnection && input.modelId === previous.modelId ? previous.contextWindow : input.contextWindow,
      pricing: input.pricing === undefined && sameConnection && input.modelId === previous.modelId ? previous.pricing : input.pricing ?? undefined,
    });
    const { apiKey, ...connection } = saved;
    return { ...connection, hasKey: Boolean(apiKey) };
  });
  registerRoleRoutes(app, store);
  app.post("/api/skills", request => {
    const input = z.object({ path: z.string().trim().min(1) }).parse(request.body);
    const path = realpathSync(resolve(input.path));
    if (!lstatSync(path).isDirectory() || !existsSync(join(path, "SKILL.md"))) {
      throw new AppError(400, "SKILL_INVALID", "请选择包含 SKILL.md 的目录");
    }
    const { content } = readText(path, "SKILL.md");
    const name = content.match(/^name:\s*([^\n]+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "");
    if (!name) throw new AppError(400, "SKILL_INVALID", "SKILL.md 需要声明 Skill 名称");
    return store.saveSkill({ id: createHash("sha256").update(path).digest("hex").slice(0, 24), name, path });
  });

  let browserInstall: AbortController | undefined;
  app.post("/api/setup/chromium", async () => {
    if (browserInstall) throw new AppError(409, "INSTALL_BUSY", "正在安装 Chromium");
    browserInstall = new AbortController();
    try {
      const entry = join(dirname(require.resolve("playwright/package.json")), "cli.js");
      const result = await run(process.execPath, [entry, "install", "chromium"], { cwd: data, timeout: 600_000, signal: browserInstall.signal });
      if (result.code) throw new AppError(502, "CHROMIUM_INSTALL", result.output.slice(-3500) || "Chromium 安装失败");
      return { ok: true, output: result.output };
    } finally { browserInstall = undefined; }
  });

  const streams = new Set<() => void>();
  app.get("/api/events", (request, reply) => {
    const query = z.object({ after: z.coerce.number().int().nonnegative().optional() }).parse(request.query);
    const lastId = Number(request.headers["last-event-id"] ?? query.after ?? 0);
    const after = Number.isSafeInteger(lastId) && lastId > 0 ? lastId : 0;
    const headers: Record<string, string> = {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no",
    };
    if (request.headers.origin) {
      headers["Access-Control-Allow-Origin"] = request.headers.origin;
      headers.Vary = "Origin";
    }
    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, headers);
    response.write(": ready\n\n");
    function send(event: TaskEvent) {
      if (!response.writableEnded && !response.destroyed) {
        const ok = response.write("id: " + event.seq + "\ndata: " + JSON.stringify(event) + "\n\n");
        if (!ok) response.end();
      }
    }
    function live(event: MainLive) {
      if (!response.writableEnded && !response.destroyed && !response.write("data: " + JSON.stringify(event) + "\n\n")) response.end();
    }
    liveClients.add(live);
    const heartbeat = setInterval(() => { if (!response.writableEnded) response.write(": heartbeat\n\n"); }, 15000);
    const stop = () => {
      liveClients.delete(live); clients.delete(send); streams.delete(stop); clearInterval(heartbeat);
      if (!response.writableEnded) response.end();
    };
    response.once("close", stop);
    streams.add(stop);
    clients.add(send);
    if (after) for (const event of store.events(undefined, after)) send(event);
  });
  app.addHook("preClose", async () => {
    stopping = true;
    for (const socket of awaitingRequest) socket.destroy();
    browserInstall?.abort();
    for (const stop of streams) stop();
  });
  return app;
}
