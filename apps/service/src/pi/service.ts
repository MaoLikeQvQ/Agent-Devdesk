import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { mcpName, piControlsSchema, piScopeSchema, piServerSchema,
  type PiRole, type PiScope, type PiSnapshot, type PiToolInfo } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import { MediaService, mediaSessionAccess } from "../media/index.js";
import type { ImageConnection } from "../media/access.js";
import { registerWebAccessRoutes, WebAccessService } from "../web-access/index.js";
import { McpRegistry } from "./mcp.js";
import { PiStore, keyOf } from "./store.js";
import { SessionCapabilities } from "./session.js";

const scopeInput = z.strictObject({ scope: piScopeSchema });
const mutation = scopeInput.extend({ revision: z.number().int().nonnegative() });
const controls = mutation.extend({ controls: piControlsSchema });
const configure = mutation.extend({
  confirmed: z.literal(true), server: piServerSchema,
  token: z.string().trim().min(1).max(4096).regex(/^[\x21-\x7e]+$/).optional(),
});
const operation = mutation.extend({ name: mcpName, action: z.enum(["connect", "disconnect", "remove", "login", "logout"]) });
const stopped = () => new AppError(403, "TOOLS_SCOPE", "请从当前项目的有效主会话操作");
type Access = ReturnType<typeof mediaSessionAccess>;
type Capture = { revision: string; at: string; tools: PiToolInfo[] };

export class PiCapabilities {
  readonly db: PiStore;
  readonly web: WebAccessService;
  readonly media: MediaService;
  readonly mcp: McpRegistry;
  private readonly network = new Map<string, AbortController>();
  private readonly sessions = new Set<SessionCapabilities>();
  private readonly history = new Map<string, Capture>();

  constructor(data: string, private access: Access) {
    this.db = new PiStore(data);
    this.web = new WebAccessService(data, { onChange: () => this.refresh() });
    this.media = new MediaService(data, { ...access, onUsage: (usage, scope) => this.db.record(keyOf(scope), "main", usage) });
    this.mcp = new McpRegistry(this.db, this.web);
  }

  signature(project: string) { return this.db.read(project).revision + "/" + this.web.settings().revision; }
  revision(scope: PiScope) { return this.signature(keyOf(scope)); }
  prepare(scope: PiScope, role: PiRole, connection?: ImageConnection) {
    return new SessionCapabilities(this, scope, role, connection);
  }
  open(session: SessionCapabilities) { this.sessions.add(session); }
  release(session: SessionCapabilities) { this.sessions.delete(session); }

  capture(session: SessionCapabilities, tools: PiToolInfo[]) {
    const id = session.project + "/" + (session.role === "main" ? "main/" + session.scope.sessionId : session.role);
    this.history.delete(id);
    this.history.set(id, { revision: session.revision, at: new Date().toISOString(), tools });
    if (this.history.size > 256) this.history.delete(this.history.keys().next().value!);
  }

  networkSignal(project: string) {
    let token = this.network.get(project);
    if (!token) this.network.set(project, token = new AbortController());
    return token.signal;
  }

  refresh(project?: string) {
    for (const [key, token] of this.network) if (!project || project === key) {
      this.network.delete(key);
      token.abort();
    }
    this.mcp.revoke(project);
    for (const session of this.sessions) if (!project || project === session.project) session.close();
  }

  end(scope: PiScope) {
    for (const session of this.sessions) {
      if (session.project === keyOf(scope) && session.scope.sessionId === scope.sessionId) session.close();
    }
    this.media.cancelSession(scope);
    this.history.delete(keyOf(scope) + "/main/" + scope.sessionId);
  }

  snapshot(scope: PiScope): PiSnapshot {
    this.access.validate(scope);
    const project = keyOf(scope);
    const { controls, servers, revision } = this.db.read(project);
    const signature = this.signature(project);
    const latest = (id: string) => {
      const row = this.history.get(project + "/" + id);
      if (row?.revision === signature) return { capturedAt: row.at, tools: row.tools };
    };
    return {
      revision, controls, servers: servers.map(server => this.mcp.view(project, server)),
      ...(latest("main/" + scope.sessionId) ?? { tools: [] }),
      ...this.db.usage(project, scope.sessionId),
      recentRoles: scope.projectId ? { taskLead: latest("taskLead"), worker: latest("worker") } : undefined,
      projectUsage: scope.projectId ? this.db.usage(project) : undefined,
    };
  }

  register(app: FastifyInstance, origins: ReadonlySet<string>, authenticated: boolean) {
    const local = (request: FastifyRequest) => {
      const origin = request.headers.origin;
      if (!origin || !origins.has(origin) || (!authenticated && !/^http:\/\/(localhost|127\.0\.0\.1):1420$/.test(origin)) ||
          !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress ?? "") ||
          request.headers.forwarded || request.headers["x-forwarded-for"])
        throw new AppError(403, "TOOLS_LOCAL_ONLY", "请从本机工作台执行此操作");
    };
    app.addHook("onClose", async () => {
      this.refresh();
      await this.mcp.settled();
      this.web.dispose();
      this.db.close();
    });
    this.media.register(app, local);
    registerWebAccessRoutes(app, this.web, local);
    app.post("/api/pi/state", request => this.snapshot(scopeInput.parse(request.body).scope));
    app.put("/api/pi/controls", request => {
      local(request);
      const input = controls.parse(request.body);
      this.access.validate(input.scope);
      const project = keyOf(input.scope);
      this.db.save(project, input.revision, config => { config.controls = input.controls; });
      this.refresh(project);
      return this.snapshot(input.scope);
    });
    app.put("/api/pi/mcp", request => {
      local(request);
      const input = configure.parse(request.body);
      if (!input.scope.projectId) throw stopped();
      this.access.validate(input.scope);
      const project = keyOf(input.scope);
      this.mcp.configure(project, input.revision, input.server, input.token);
      this.refresh(project);
      return this.snapshot(input.scope);
    });
    app.post("/api/pi/mcp", async request => {
      local(request);
      const { scope, revision, name, action } = operation.parse(request.body);
      if (!scope.projectId) throw stopped();
      this.access.validate(scope);
      const project = keyOf(scope);
      const config = this.db.read(project);
      const server = config.servers.find(item => item.name === name);
      if (!server || config.revision !== revision) throw new AppError(409, "MCP_STALE", "服务配置已变化，请刷新");
      let loginUrl: string | undefined;
      if (action === "login") {
        loginUrl = await this.mcp.signIn(project, server);
      } else {
        if (action === "connect") await this.mcp.inspect(project, server, revision);
        else this.db.save(project, revision, updated => {
          if (action === "remove") updated.servers = updated.servers.filter(item => item.name !== name);
          else {
            const entry = updated.servers.find(item => item.name === name)!;
            if (action === "disconnect") entry.exposure = "hidden";
            else {
              entry.tools = [];
              entry.resources = false;
            }
          }
          if (action !== "disconnect") this.db.clearSecrets(project, name);
        });
        this.refresh(project);
      }
      return { snapshot: this.snapshot(scope), loginUrl };
    });
  }
}
