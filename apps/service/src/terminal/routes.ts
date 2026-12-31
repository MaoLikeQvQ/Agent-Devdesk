import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { TerminalHandle, TerminalScope } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import type { ProjectRuntimeManager } from "../engine/project-runtime.js";
import type { Workflow } from "../workflow/workflow.js";
import { PtyBackend } from "./backend.js";
import { TerminalSession } from "./session.js";
import { terminalWorkspace } from "./workspaces.js";

const key = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const scope = z.strictObject({ projectId: key, sessionId: key, runtimeId: key.optional() });
const size = z.strictObject({ cols: z.number().int().min(2).max(500), rows: z.number().int().min(1).max(240) });
const start = z.strictObject({
  scope, size, taskId: key.nullable(), revision: z.number().int().nonnegative(),
  profile: z.enum(["shell", "pi"]), confirmed: z.literal(true),
});
const handle = z.strictObject({ scope, id: z.uuid() });
const control = handle.extend({
  sequence: z.number().int().positive(), size: size.optional(), data: z.string().min(1).max(32_768).optional(),
}).refine(row => !!row.size || !!row.data);
const output = handle.extend({ cursor: z.number().int().nonnegative(), background: z.boolean().optional() });

const loopback = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const devOrigins = new Set(["http://127.0.0.1:1420", "http://localhost:1420"]);
const stale = () => new AppError(409, "TERMINAL_WORKSPACE_CHANGED", "会话或工作区已失效，请重新打开终端");
type Live = { session: TerminalSession; close: () => Promise<void> };

export function registerTerminalRoutes(
  app: FastifyInstance, workflow: Workflow, projects: () => ProjectRuntimeManager,
  origins: ReadonlySet<string>, authenticated: boolean,
) {
  const native = new PtyBackend();
  const pending = new Map<AbortController, string>();
  const live = new Map<string, Live>();
  let shuttingDown = false;

  // The application hook has already checked Host, the bearer token and CORS.
  // A PTY additionally requires a local socket and an explicit trusted window.
  function admit(request: FastifyRequest) {
    const { origin } = request.headers;
    if (!origin || !origins.has(origin) || (!authenticated && !devOrigins.has(origin)) ||
      !loopback.has(request.socket.remoteAddress ?? "") || request.headers.forwarded || request.headers["x-forwarded-for"])
      throw new AppError(403, "TERMINAL_LOCAL_ONLY", "请从本机工作台打开终端");
    if (shuttingDown) throw new AppError(503, "TERMINAL_STOPPING", "工作台正在退出");
  }

  const options = { logLevel: "silent", bodyLimit: 256 * 1024, onRequest: async (request: FastifyRequest) => admit(request) } as const;
  const reap = setInterval(() => {
    for (const row of live.values()) {
      if (Date.now() - row.session.lastSeen > 90_000) void row.close();
    }
  }, 15_000);
  reap.unref();
  app.addHook("preClose", async () => {
    shuttingDown = true;
    clearInterval(reap);
    for (const stop of pending.keys()) stop.abort();
    await Promise.all([...live.values()].map(row => row.close()));
    native.dispose();
  });

  function workspace(owner: TerminalScope, running: boolean) {
    try { return terminalWorkspace(workflow, projects(), owner, running); }
    catch { throw stale(); }
  }

  function current(id: string, owner: TerminalScope) {
    const row = live.get(id);
    if (!row || row.session.scope.projectId !== owner.projectId || row.session.scope.runtimeId !== owner.runtimeId ||
      row.session.scope.sessionId !== owner.sessionId) throw new AppError(404, "TERMINAL_UNKNOWN", "当前会话找不到该终端");
    return row;
  }

  app.post("/api/terminal/targets", options, async request => {
    const input = z.strictObject({ scope }).parse(request.body);
    const access = workspace(input.scope, false);
    try { return access.list(); } finally { access.release(); }
  });

  app.post("/api/terminal/open", options, async (request, reply): Promise<TerminalHandle> => {
    const input = start.parse(request.body);
    if (pending.size + live.size >= 8) throw new AppError(409, "TERMINAL_LIMIT", "已打开 8 个终端，请先关闭一个标签页");
    const access = workspace(input.scope, true);
    const stop = new AbortController();
    const interrupted = () => { if (!reply.raw.writableFinished) stop.abort(); };
    reply.raw.once("close", interrupted);
    pending.set(stop, input.scope.projectId);
    const releaseStop = access.onStop?.(() => stop.abort());
    let attached = false;
    try {
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(12_000)]);
      const { target, check } = await access.resolve(input.taskId, input.revision, signal).catch(() => { throw stale(); });
      signal.throwIfAborted();
      check();
      const id = randomUUID();
      const { pty, program } = native.spawn(target.cwd, input.profile, input.size, workflow.data, input.scope.projectId);
      const session = new TerminalSession(input.scope, pty, check);
      let closing: Promise<void> | undefined;
      const close = () => closing ??= session.close().finally(() => {
        live.delete(id);
        releaseStop?.();
        access.release();
      });
      live.set(id, { session, close });
      attached = true;
      stop.signal.addEventListener("abort", () => { void close(); }, { once: true });
      return { id, program, target };
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(503, "TERMINAL_START_FAILED", "无法启动终端，请检查本机命令与应用依赖");
    } finally {
      pending.delete(stop);
      if (!attached) {
        reply.raw.off("close", interrupted);
        releaseStop?.();
        access.release();
      }
    }
  });

  app.post("/api/terminal/read", options, async (request, reply) => {
    const input = output.parse(request.body);
    const row = current(input.id, input.scope);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    reply.raw.once("close", cancel);
    try { return await row.session.read(input.cursor, controller.signal, input.background); }
    catch (error) {
      if (!(error instanceof AppError) || error.code !== "TERMINAL_CURSOR") await row.close();
      throw error instanceof AppError ? error : stale();
    } finally { reply.raw.off("close", cancel); }
  });

  app.post("/api/terminal/control", options, async request => {
    const input = control.parse(request.body);
    const row = current(input.id, input.scope);
    try { row.session.control(input); }
    catch (error) {
      if (!(error instanceof AppError) || !["TERMINAL_SEQUENCE", "TERMINAL_CLOSED"].includes(error.code)) await row.close();
      throw error instanceof AppError ? error : stale();
    }
    return { ok: true };
  });

  app.post("/api/terminal/close", options, async request => {
    const { id, scope } = handle.parse(request.body);
    if (live.has(id)) await current(id, scope).close();
    return { ok: true };
  });

  return {
    get hasActivity() { return pending.size > 0 || live.size > 0; },
    assertIdle(projectId: string) {
      if ([...pending.values()].includes(projectId) || [...live.values()].some(row => row.session.scope.projectId === projectId))
        throw new AppError(409, "PROJECT_BUSY", "请先关闭该项目的终端标签页");
    },
  };
}
