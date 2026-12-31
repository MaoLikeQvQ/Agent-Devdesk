import { PiCapabilities } from "../pi/service.js";
import { mediaSessionAccess } from "../media/index.js";
import { registerTerminalRoutes } from "../terminal/routes.js";
import { RequestLogs } from "../privacy/request-logs.js";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError, activeStates } from "../domain/domain.js";
import { registerMemoryOverview } from "../resources/memory-overview.js";
import { WorkspaceMemories } from "./workspace-memories.js";
import { registerKnowledgeRoutes } from "../engine/knowledge-routes.js";
import { localQuestionSchema } from "@agent-devdesk/contracts/engine/knowledge.js";
import { sensitive } from "../engine/knowledge-events.js";
import { LocalError, LocalLookup } from "../engine/local-lookup.js";
import { Runtime } from "../engine/runtime.js";
import { permittedTools } from "../domain/roles.js";
import { mainPreviewTools } from "../previews/tools.js";
import { previewRuntime } from "../previews/runtime.js";
import { registerEngineRoutes } from "../engine/app.js";
import { serverConfig, serviceConfig, serviceModelSettingsFile } from "../engine/config.js";
import { listProjectFiles, previewProjectFile, readProjectFile, searchProjectFiles } from "../engine/project-files.js";
import { repositoryGit, verifyProjectRepository } from "../engine/repository.js";
import { ServiceLogs } from "../engine/logs.js";
import { ModelSettingsStore } from "../engine/model-settings.js";
import { ProjectRuntimeManager } from "../engine/project-runtime.js";
import { acquireServiceOwnership, prepareServiceRoot, ProjectRegistry, samePath } from "../engine/project-registry.js";
import { ComputeService } from "../compute/service.js";
import { resolveRoleModel } from "../workflow/role-run.js";
import { registerPrivacyRoutes } from "../privacy/routes.js";
import { quoteRequest } from "../agent/model-usage.js";
import { recordModelUsage } from "../engine/model-usage.js";
import { managedModelApi, managedProviderId } from "../engine/model-runtime.js";
import { makeCatalog } from "../compute/catalog.js";
import { computeActionSchema, type Project } from "@agent-devdesk/contracts";
import type { Workflow } from "../workflow/workflow.js";
import type { registerPreviewRoutes } from "../previews/routes.js";

type Previews = ReturnType<typeof registerPreviewRoutes>;

/** A project can keep both histories, but only one scheduler may write at a time. */
export function registerProjectEngine(
  app: FastifyInstance, workflow: Workflow, previews: Previews, allowedOrigins: ReadonlySet<string>, requireGit?: () => Promise<void>, authenticated = false,
) {
  const { store, data } = workflow;
  let currentRegistry: ProjectRegistry | undefined;
  registerMemoryOverview(app, store, () => currentRegistry);
  const lookup = new LocalLookup();
  // Inherits the workspace host, origin and token checks; no project lease or model transport.
  app.post("/api/knowledge/ask-local", { bodyLimit: 8192 }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const input = localQuestionSchema.safeParse(request.body);
    if (!input.success || request.url.includes("?") || sensitive(input.data.q))
      return reply.code(400).send({ code: "LOCAL_INVALID" });
    const controller = new AbortController();
    const cancel = () => controller.abort();
    reply.raw.once("close", cancel);
    try {
      if (!currentRegistry) throw new LocalError("LOCAL_UNAVAILABLE");
      return await lookup.ask({ store, registry: currentRegistry }, input.data.q, controller.signal);
    } catch (error) {
      const code = error instanceof LocalError ? error.code : "LOCAL_UNAVAILABLE";
      return reply.code(code === "LOCAL_BUSY" ? 429 : code === "LOCAL_CHANGED" ? 409 : code === "LOCAL_TIMEOUT" ? 504 : 503)
        .send({ code });
    } finally { reply.raw.off("close", cancel); }
  });
  const compute = new ComputeService(data, makeCatalog(store, data, () => currentRegistry), false, workflow.updates);
  const requestLogs = new RequestLogs(store.requestLogsEnabled());
  compute.requestLogs = requestLogs;
  app.get("/api/request-logs", async request => {
    const { summary } = z.object({ summary: z.literal("true").optional() }).parse(request.query);
    return requestLogs.snapshot(summary === "true");
  });
  app.get("/api/request-logs/:id", async request => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const detail = requestLogs.detail(id);
    if (!detail) throw new AppError(404, "LOG_EXPIRED", "日志已清除或过期");
    return detail;
  });
  app.put("/api/request-logs", async request => {
    const { enabled } = z.strictObject({ enabled: z.boolean() }).parse(request.body);
    store.setRequestLogsEnabled(enabled);
    requestLogs.configure(enabled);
    return requestLogs.snapshot(true);
  });
  workflow.compute = workflow.discussions.compute = compute;
  app.addHook("onReady", () => compute.start());
  app.addHook("onClose", () => compute.close());
  app.get("/api/compute", async () => compute.state());
  app.post("/api/compute", async request => {
    const input = computeActionSchema.parse(request.body);
    try { return await compute.action(input); }
    catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(409, "COMPUTE_UNAVAILABLE",
        input.action === "pair" ? "无法配对，请核对局域网地址、共享开关和网络权限" :
        "算力操作未完成，请刷新后核对设备状态、权限和设置");
    }
  });
  const writes = new Map<string, number>();
  let projects: ProjectRuntimeManager;
  const workspaceData = realpathSync.native(data);
  const root = join(workspaceData, "engine");
  if (lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error("项目运行数据目录不能是符号链接");
  const config = prepareServiceRoot({
    ...serviceConfig(Number(process.env.AGENT_DEVDESK_PORT ?? 4311), root),
    workspaceData, requireGit, defaultApproval: "human", updates: workflow.updates,
  });
  // All external-tool data belongs under the existing non-registerable service root.
  const capabilities = new PiCapabilities(config.root, mediaSessionAccess(store, () => projects));
  capabilities.register(app, allowedOrigins, authenticated);
  workflow.capabilities = workflow.discussions.capabilities = capabilities;
  const terminals = registerTerminalRoutes(app, workflow, () => projects, allowedOrigins, authenticated);
  let memories: WorkspaceMemories | undefined;
  registerPrivacyRoutes(app, scope => {
    if (scope.runtimeId) {
      if (!scope.projectId) throw new Error("Missing project");
      const lease = projects.acquire(scope.projectId, false);
      try {
        const session = lease.runtime.store.session(scope.sessionId);
        if (lease.runtimeId !== scope.runtimeId || session.target !== "main" || session.archived)
          throw new Error("Inactive session");
        const config = lease.runtime.factory.modelSettingsStore.read();
        const selected = config.models.find(row => row.id === (config.roles.main ?? config.defaultModelId));
        return {
          model: selected && { ...selected, protocol: managedModelApi(selected) },
          keys: config.models.map(row => row.apiKey), revision: config.revision,
          recordUsage(entryId, usage) {
            if (!selected) return;
            recordModelUsage(lease.runtime.store, {
              provider: managedProviderId(selected), modelId: selected.modelId, baseUrl: selected.baseUrl,
              api: managedModelApi(selected), sessionId: scope.sessionId, entryId, executionId: entryId, taskId: null,
              input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
            });
          },
        };
      } finally { lease.release(); }
    }
    const session = store.session(scope.sessionId);
    if (session.archived || session.target !== "main" || scope.projectId !== session.projectId) throw new Error("Inactive session");
    const main = store.roles(session.projectId ?? undefined).find(role => role.id === "main");
    const keys = [store.model().apiKey, ...store.connections().map(row => row.apiKey)];
    try {
      const { model } = resolveRoleModel(store, main, session.preferences);
      return {
        model, keys,
        recordUsage(id, usage) {
          store.usage.record({
            id, timestamp: new Date().toISOString(), usd: quoteRequest(usage, model, model.pricing).usd,
            tokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
          });
        },
      };
    } catch (error) {
      if (error instanceof AppError && error.code === "MODEL_REQUIRED") return { keys };
      throw error;
    }
  }, requestLogs);
  function requireIdle(path: string) {
    const project = store.projects().find(item => samePath(item.path, path));
    if (!project) return;
    const { id } = project;
    terminals.assertIdle(id);
    capabilities.media.assertIdle(id);
    const busy = new Set(workflow.discussions.busySessionIds());
    if (writes.has(id) || previews.active("projects", id) ||
        store.sessions(id).some(s => busy.has(s.id) || previews.generating(s.id) || store.queued(s.id).length) ||
        store.tasks(id).some(t => activeStates.has(t.status) || workflow.isActive(t.id) ||
          workflow.isConsulting(t.id) || previews.active("tasks", t.id))) {
      throw new AppError(409, "PROJECT_BUSY", "请先停止原有任务、会话和预览，再启动项目运行时");
    }
  }

  app.addHook("preHandler", async (request, reply) => {
    if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
    const route = request.routeOptions.url ?? "";
    const kind = /^\/api\/(projects|tasks|sessions)\/:id\//.exec(route)?.[1];
    if (!kind || route === "/api/projects/:id/engine" || route === "/api/projects/:id/preview/authorization") return;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const owner = kind === "tasks" ? store.task(id).projectId : kind === "sessions" ? store.session(id).projectId : id;
    // Sidebar visibility never changes the running project or its worktree.
    if (owner === null || route === "/api/sessions/:id/archive") return;
    const project = store.project(owner);
    if (projects.owns(project.path))
      throw new AppError(409, "PROJECT_ENGINE_ACTIVE", "请先停止该项目的新版运行时，再操作原有任务");
    writes.set(owner, (writes.get(owner) ?? 0) + 1);
    const finish = () => {
      reply.raw.off("finish", finish);
      reply.raw.off("close", finish);
      const count = writes.get(owner)! - 1;
      if (count) writes.set(owner, count);
      else writes.delete(owner);
    };
    reply.raw.once("finish", finish);
    reply.raw.once("close", finish);
  });

  // Browsing from an existing workspace chat must not start a competing scheduler.
  app.get("/api/projects/:id/browse/:operation", async request => {
    const { id, operation } = z.object({
      id: z.string().uuid(), operation: z.enum(["files", "file", "search", "preview"]),
    }).parse(request.params);
    const { path } = store.project(id);
    if (realpathSync.native(path) !== path)
      throw new AppError(409, "PROJECT_BINDING_CHANGED", "项目目录已变化，请重新核对登记目录");
    const git = !!lstatSync(join(path, ".git"), { throwIfNoEntry: false });
    if (!git && operation !== "preview")
      throw new AppError(409, "PROJECT_FOLDER_ONLY", "普通目录使用文件夹浏览");
    const config = serverConfig(path, data, 0);
    const tasks = store.tasks(id);
    if (operation === "preview") tasks.push(...store.trashedTasks(id));
    const excluded = tasks.flatMap(task => task.workspaceMode !== "shared" && task.worktree ? [task.worktree] : []);
    if (git) {
      await requireGit?.();
      const repository = await verifyProjectRepository(path, repositoryGit, AbortSignal.timeout(10000));
      if (repository.root !== path) throw new AppError(409, "PROJECT_BINDING_CHANGED", "项目目录已变化");
      excluded.push(repository.gitDir);
    }
    if (operation === "search") {
      const { q } = z.strictObject({ q: z.string().max(256) }).parse(request.query);
      return searchProjectFiles(config, q, excluded);
    }
    const input = z.strictObject({ path: z.string().max(4096).default("") }).parse(request.query);
    if (operation === "preview") return previewProjectFile(config, input.path, excluded, git);
    return operation === "files"
      ? listProjectFiles(config, input.path, excluded)
      : readProjectFile(config, input.path, excluded);
  });

  app.post("/api/projects/:id/engine", async request => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    z.strictObject({}).parse(request.body ?? {});
    const { path } = store.project(id);
    const registered = () => projects.registry.list().find(item => samePath(item.root, path));
    let record = registered();
    if (!record) {
      // A normal folder uses workspace conversations. Never hide a broken registered binding.
      if (realpathSync.native(path) === path && !lstatSync(join(path, ".git"), { throwIfNoEntry: false })) {
        throw new AppError(409, "PROJECT_FOLDER_ONLY", "此目录可直接使用普通会话和提案草稿");
      }
      try { await projects.add(path); }
      catch (error) {
        if (!(error instanceof AppError && error.code === "PROJECT_EXISTS" && registered())) throw error;
      }
      record = registered();
    }
    if (!record) throw new AppError(409, "PROJECT_BINDING_CHANGED", "原项目路径已变化，请重新登记");
    store.project(id);
    await projects.start(record.id);
    return projects.get(record.id);
  });

  app.register(async scoped => {
    registerKnowledgeRoutes(scoped, id => {
      const service = store.workspaceMemory?.(id)?.knowledge;
      if (!service) throw new AppError(503, "KNOWLEDGE_UNAVAILABLE", "知识库暂时不可用");
      return service;
    });
  }, { prefix: "/api/workspace-knowledge/:scope" });

  app.register(async scoped => {
    const release = acquireServiceOwnership(config);
    const logs = new ServiceLogs(config.root);
    let registry: ProjectRegistry | undefined;
    const cleanup = async () => {
      store.workspaceMemory = undefined;
      store.wakeWorkspaceLearning = undefined;
      try { await memories?.close(); registry?.close(); await logs.close(); }
      finally { release(); }
    };
    try {
      currentRegistry = registry = new ProjectRegistry(config);
      projects = new ProjectRuntimeManager(config, registry, (project, database) => {
        const id = store.projects().find(item => samePath(item.path, project.project))?.id;
        memories!.bind(project, id);
        const roles = store.roles(id);
        if (id || project.projectId) project.compute = {service: compute, projectId: id ?? project.projectId!};
        project.workspacePolicy = {
          capabilities,
          tools: role => permittedTools(role, roles.find(item => item.id === role)?.tools ?? []),
          previews: id ? (signal, fullAccess) => mainPreviewTools(store, data, id, signal, fullAccess) : undefined,
          stopPreview: id ? () => previewRuntime(store, data).stop("projects" + id) : undefined,
        };
        return new Runtime(project, database, undefined, roles.find(item => item.id === "worker")?.workerSlots, workflow.taskAwake);
      }, requireIdle);
      memories = new WorkspaceMemories(store, projects);
      store.workspaceMemory = id => memories!.get(id);
      store.wakeWorkspaceLearning = id => memories!.wake(id);
      await logs.init();
      // Use route templates only. Never capture query strings, headers or request bodies.
      scoped.addHook("onResponse", async (request, reply) => {
        const route = request.routeOptions.url;
        if (!route || route.startsWith("/api/v2/logs/")) return;
        logs.append(Buffer.from(`${new Date().toISOString()} ${request.method} ${route} ${reply.statusCode}\n`));
      });
      scoped.post("/models/from-workspace", request => {
        const input = z.strictObject({ connectionId: z.string().uuid().optional(), expectedRevision: z.number().int().nonnegative() }).parse(request.body);
        const source = input.connectionId ? store.connection(input.connectionId) : store.effectiveModel();
        if (!source.baseUrl || !source.modelId) throw new AppError(400, "MODEL_CONFIGURATION_REQUIRED", "请先配置模型连接");
        const local = ["127.0.0.1", "localhost", "[::1]"].includes(new URL(source.baseUrl).hostname);
        const models = new ModelSettingsStore(serviceModelSettingsFile(config));
        try {
          const result = models.save({
            expectedRevision: input.expectedRevision,
            modelId: source.modelId, baseUrl: source.baseUrl, contextWindow: source.contextWindow,
            protocol: source.protocol === "anthropic-messages" ? "anthropic" :
              source.protocol === "openai-responses" ? "openai-responses" : "openai",
            apiKey: source.apiKey || (local ? "agent-devdesk-local" : undefined),
          });
          projects.broadcast("models");
          return result;
        } finally { models.close(); }
      });
      await registerEngineRoutes(scoped, config, projects, { logs, allowedOrigins, onClose: cleanup });
    } catch (error) {
      await cleanup();
      throw error;
    }
  }, { prefix: "/api/v2" });
  return {
    get hasUpdateActivity() {
      return writes.size > 0 || terminals.hasActivity || capabilities.media.hasActivity || compute.hasActivity || projects.hasUpdateActivity;
    },
    recentSessions: (workspace: Project[]) => projects.recentSessions(workspace),
    releaseMemories: (id: string) => memories?.remove(id),
    terminals,
  };
}
