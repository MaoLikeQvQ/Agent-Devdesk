import Fastify, { LogController } from "fastify";
import type { FastifyInstance } from "fastify";
import { z, ZodError } from "zod";
import { AppError } from "./store.js";
import type { ServiceConfig } from "./config.js";
import type { ServiceLogs } from "./logs.js";
import { isSandboxedPrototypeRead } from "./prototype-routes.js";
import { registerRuntimeRoutes } from "./routes.js";
import { bindProjectRequests, projectRuntime, projectLease, projectApiPrefix } from "./project-request.js";
import type { ProjectAccess } from "./project-runtime.js";
import { listProjectDirectories } from "./project-directories.js";
import { projectAddSchema, projectDirectorySchema, projectIdSchema, projectStopSchema } from "@agent-devdesk/contracts/engine/projects.js";
import { diagnosticAttachment } from "./diagnostic-download.js";
import { registerServiceModelRoutes } from "./service-models.js";
import { registerServiceSkillsRoutes } from "./service-skills.js";

export async function buildServer(
  config: ServiceConfig,
  projects: ProjectAccess,
  options: {
    onClose?: () => Promise<void>;
    logger?: boolean;
    logs?: ServiceLogs;
  } = {},
) {
  const app = Fastify({
    logger:
      options.logger === false
        ? false
        : {
            level: "info",
            stream: process.stdout,
            redact: [
              "req.headers.authorization",
              "req.headers.cookie",
              "*.apiKey",
              "*.token",
            ],
          },
    logController: new LogController({
      disableRequestLogging: (request) => request.url.split("?")[0] === "/api/logs/tail" || request.url.split("?")[0] === "/api/logs/export",
    }),
    bodyLimit: 100_000,
  });
  const allowedHosts = new Set([
    `127.0.0.1:${config.port}`,
    `localhost:${config.port}`,
  ]);
  const allowedOrigins = new Set([
    `http://127.0.0.1:${config.port}`,
    `http://localhost:${config.port}`,
  ]);
  app.addHook("onRequest", async (request) => {
    const host = request.headers.host;
    if (!host || !allowedHosts.has(host))
      throw new AppError(403, "INVALID_HOST", "服务只接受已配置的本机访问地址");
    const origin = request.headers.origin;
    if (
      origin &&
      !allowedOrigins.has(origin) &&
      !(origin === "null" && isSandboxedPrototypeRead(request))
    )
      throw new AppError(403, "INVALID_ORIGIN", "请求来源不被允许");
  });
  await app.register(async scoped => {
    await registerEngineRoutes(scoped, config, projects, options);
  }, { prefix: "/api" });
  return app;
}

export async function registerEngineRoutes(
  app: FastifyInstance, config: ServiceConfig, projects: ProjectAccess,
  options: { logs?: ServiceLogs; onClose?: () => Promise<void>; allowedOrigins?: ReadonlySet<string> },
) {
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError)
      return reply.code(400).send({
        code: "INVALID_INPUT",
        message: error.issues[0]?.message ?? "请求格式不正确",
        details: error.issues.map((i) => ({
          path: i.path,
          message: i.message,
        })),
      });
    if (error instanceof AppError)
      return reply
        .code(error.status)
        .send({ code: error.code, message: error.message });
    if ((error as { statusCode?: number }).statusCode === 413)
      return reply
        .code(413)
        .send({
          code: "REQUEST_TOO_LARGE",
          message: "消息或附件超过请求大小限制",
        });
    request.log.error({ err: error }, "request failed");
    return reply.code(500).send({
      code: "INTERNAL_ERROR",
      message: "操作未完成，请查看服务端诊断",
    });
  });
  app.get("/logs/tail", async (_request, reply) => {
    reply.header("Cache-Control", "no-store").type("text/plain; charset=utf-8");
    if (!options.logs) return reply.code(503).send("Log capture unavailable");
    try {
      const result = await options.logs.tailWithStatus();
      if (result.incomplete) reply.header("X-Log-Capture-Incomplete", "1");
      return reply.send(result.text);
    }
    catch { return reply.code(503).send("Log capture unavailable"); }
  });
  app.route({
    method: ["GET", "HEAD"], url: "/logs/export",
    handler: async (request, reply) => {
      const exportedAt = new Date();
      reply.header("Cache-Control", "no-store");
      if (!options.logs) return reply.code(503).send();
      let snapshot: Awaited<ReturnType<ServiceLogs["snapshot"]>>;
      try { snapshot = await options.logs.snapshot(); }
      catch { return reply.code(503).send(); }
      if (snapshot.incomplete) reply.header("X-Log-Capture-Incomplete", "1");
      if (!snapshot.size) { await snapshot.release(); return reply.code(404).send(); }
      reply.type("text/plain; charset=utf-8").header("Content-Disposition", diagnosticAttachment("pidone", "log", exportedAt)).header("Content-Length", snapshot.size);
      if (request.method === "HEAD") { await snapshot.release(); return reply.send(); }
      return reply.send(options.logs.stream(snapshot));
    },
  });
  app.get("/health", async () => ({ ok: true }));
  registerServiceModelRoutes(app, config, projects);
  registerServiceSkillsRoutes(app, config, projects);
  const id = (request: { params: unknown }) => projectIdSchema.parse((request.params as { projectId?: string }).projectId);
  app.get("/projects", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return projects.list();
  });
  app.get("/project-directories", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const { path } = z.object({ path: projectDirectorySchema.optional() }).strict().parse(request.query);
    return listProjectDirectories(config, path);
  });
  app.post("/projects", async (request, reply) => reply.code(201).send(await projects.add(projectAddSchema.parse(request.body).path)));
  app.get("/projects/:projectId", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return projects.get(id(request));
  });
  app.post("/projects/:projectId/start", async request => {
    const projectId = id(request);
    z.object({}).strict().parse(request.body ?? {});
    await projects.start(projectId);
    return projects.get(projectId);
  });
  app.post("/projects/:projectId/stop", async request => {
    const projectId = id(request);
    await projects.stop(projectId, projectStopSchema.parse(request.body ?? {}).confirmed);
    return projects.get(projectId);
  });
  app.post("/projects/:projectId/remove", async (request, reply) => {
    z.object({ confirmed: z.literal(true) }).strict().parse(request.body);
    projects.remove(id(request));
    return reply.code(204).send();
  });
  await app.register(async scoped => {
    bindProjectRequests(scoped, projects);
    scoped.get("/snapshot", async request => projectRuntime(request).snapshot());
    scoped.get("/events", async (request, reply) => {
      const lease = projectLease(request);
      const store = lease.runtime.store;
      const query = z
        .object({
          after: z.string().regex(/^\d+$/).optional(),
          runtimeId: z.string().min(1).max(128).optional(),
        })
        .parse(request.query);
      // Reconnecting the browser's previous subscription must not attach its
      // old document state to a newly started instance of the same project.
      if (query.runtimeId !== undefined && query.runtimeId !== lease.runtimeId)
        throw new AppError(409, "PROJECT_NOT_RUNNING", "项目 Runtime 实例已变化，请重新读取状态");
      const after = Number(
        query.after ?? request.headers["last-event-id"] ?? "0",
      );
      if (!Number.isSafeInteger(after) || after < 0)
        throw new AppError(400, "INVALID_CURSOR", "事件游标无效");
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        ...(request.headers.origin && options.allowedOrigins?.has(request.headers.origin)
          ? { "Access-Control-Allow-Origin": request.headers.origin, Vary: "Origin" } : {}),
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      let last = after;
      const sendActiveWorkers = (event: import("@agent-devdesk/contracts/engine/contracts.js").ActiveWorkersEvent) =>
        res.write(`event: active-workers\ndata: ${JSON.stringify(event)}\n\n`);
      const offActiveWorkers = store.onActiveWorkers(sendActiveWorkers);
      sendActiveWorkers({ workers: store.currentActiveWorkers() });
      const off = store.onEvent((event) => {
        if (event.seq > last) {
          last = event.seq;
          res.write(
            `id: ${event.seq}\nevent: change\ndata: ${JSON.stringify(event)}\n\n`,
          );
          // This transient event is deliberately absent from the replay below.
          const output = store.publicWorkerOutput(event);
          if (output) res.write(`event: worker-output\ndata: ${JSON.stringify(output)}\n\n`);
        }
      });
      const offDelta = store.onDelta((event) =>
        res.write(`event: delta\ndata: ${JSON.stringify(event)}\n\n`),
      );
      const sendReplyActivity = (event: import("@agent-devdesk/contracts/engine/contracts.js").ReplyActivity) =>
        res.write(`event: reply_activity\ndata: ${JSON.stringify(event)}\n\n`);
      const offReplyActivity = store.onReplyActivity(sendReplyActivity);
      for (const event of store.currentReplyActivities()) {
        sendReplyActivity(event);
        const live = store.currentChatText(event.sessionId);
        if (live) res.write(`event: delta\ndata: ${JSON.stringify(live)}\n\n`);
      }
      for (const event of store.eventList(undefined, after)) {
        last = event.seq;
        res.write(
          `id: ${event.seq}\nevent: change\ndata: ${JSON.stringify(event)}\n\n`,
        );
      }
      const heartbeat = setInterval(() => res.write(": keepalive\n\n"), 15_000);
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        off();
        offDelta();
        offReplyActivity();
        offActiveWorkers();
        res.end();
      };
      projectLease(request).onStop(close);
      reply.raw.once("close", close);
    });
    registerRuntimeRoutes(scoped, projects, options.allowedOrigins);
  }, { prefix: projectApiPrefix });
  app.addHook("preClose", async () => {
    await projects.close();
  });
  app.addHook("onClose", async () => {
    await options.onClose?.();
  });
}
