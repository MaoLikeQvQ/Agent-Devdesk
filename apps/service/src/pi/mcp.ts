import { homedir, tmpdir } from "node:os";
import { isAbsolute } from "node:path";
import {
  isMcpInputSchemaDeclarable, McpClient, normalizeMcpInputSchema, StdioTransport, StreamableHttpTransport,
  type Tool, type Resource, type ResourceTemplate,
} from "@earendil-works/pi-mcp";
import type { PiServer, PiServerView } from "@agent-devdesk/contracts";
import type { WebAccessService } from "../web-access/index.js";
import { cleanText } from "../web-access/privacy.js";
import { AppError } from "../domain/domain.js";
import { McpLogin, publicHttps } from "./oauth.js";
import { piVersion, type PiStore } from "./store.js";

type Catalog = {
  version: string;
  tools: (Pick<Tool, "name" | "inputSchema" | "description"> & { readOnly: boolean })[];
  resourceCount: number;
  templateCount: number;
};
export type McpConnection = {
  client: McpClient;
  catalog: Catalog;
  resources: Resource[];
  templates: ResourceTemplate[];
  close(): Promise<void>;
};
const offline = () => new AppError(403, "MCP_DISABLED", "已停用此服务或联网，无法连接 MCP");
const unavailable = () => new AppError(502, "MCP_UNAVAILABLE", "MCP 连接失败或超时，请核对服务、授权和工具清单");
const different = (a: PiServer, b: PiServer) => JSON.stringify(a.transport) !== JSON.stringify(b.transport);

export class McpRegistry {
  readonly login: McpLogin;
  private errors = new Map<string, string>();
  private probes = new Map<string, AbortController>();
  private closing = new Set<Promise<void>>();

  constructor(readonly db: PiStore, readonly web: WebAccessService) {
    this.login = new McpLogin(db, web);
  }

  revoke(project?: string) {
    for (const [id, stop] of this.probes) {
      if (!project || id.startsWith(project + "/")) stop.abort();
    }
    this.login.cancel(project);
  }

  async settled() { await Promise.allSettled([...this.closing]); }

  catalog(project: string, name: string): Catalog | undefined {
    const raw = this.db.secret(project, name, "catalog");
    if (raw) return JSON.parse(raw);
  }

  configure(project: string, revision: number, server: PiServer, token?: string) {
    const target = server.transport;
    if (target.type === "http") {
      const url = new URL(publicHttps(target.url));
      if (url.search || url.hash) throw new AppError(400, "MCP_URL", "服务地址不能包含查询参数或片段");
      target.url = url.href;
    } else {
      if (!isAbsolute(target.command)) throw new AppError(400, "MCP_COMMAND", "请选择本机程序的绝对路径");
      if (target.args.some(arg => /(?:^|\b)(?:api[\s_-]*key|password|authorization|secret|token)(?:=|\b)|\bsk-[\w-]{12,}/i.test(arg)))
        throw new AppError(400, "MCP_ARGUMENT", "请勿在参数中填写凭据");
    }
    this.db.save(project, revision, config => {
      const old = config.servers.find(item => item.name === server.name);
      const rotate = target.type === "http" && target.auth === "bearer" && token &&
        token !== this.db.secret(project, server.name, "token");
      if (!old || different(old, server) || rotate) {
        this.db.clearSecrets(project, server.name);
        server.tools = [];
        server.resources = false;
      }
      if (target.type === "http" && target.auth === "bearer") {
        if (token) this.db.writeSecret(project, server.name, "token", token);
        if (!this.db.secret(project, server.name, "token"))
          throw new AppError(400, "MCP_TOKEN", "请先输入该服务的令牌");
      }
      const catalog = this.catalog(project, server.name);
      if (server.tools.some(name => !catalog?.tools.some(tool => tool.name === name)))
        throw new AppError(409, "MCP_UNKNOWN_TOOL", "工具清单已变化，请重新连接服务并授权");
      config.servers = [...config.servers.filter(item => item.name !== server.name), server];
    });
    this.errors.delete(project + "/" + server.name);
  }

  view(project: string, server: PiServer): PiServerView {
    const message = this.errors.get(project + "/" + server.name);
    const catalog = this.catalog(project, server.name);
    return {
      ...server, signedIn: this.login.signedIn(project, server), message,
      state: server.exposure === "hidden" || this.web.mode() === "off" ? "disabled"
        : this.login.active(project, server.name) ? "authorizing"
        : message ? "error" : catalog ? "ready" : "offline",
      version: catalog?.version,
      catalog: catalog?.tools.map(tool => ({ name: tool.name, description: tool.description ?? "", readOnly: tool.readOnly })) ?? [],
      resourceCount: catalog?.resourceCount ?? 0, templateCount: catalog?.templateCount ?? 0,
    };
  }

  signIn(project: string, server: PiServer) {
    const target = server.transport;
    if (target.type !== "http" || target.auth !== "oauth" || server.exposure === "hidden" || this.web.mode() === "off") throw offline();
    const key = project + "/" + server.name;
    return this.login.begin(project, server.name, target.url, ok => {
      if (ok) this.errors.delete(key);
      else this.errors.set(key, "授权失败或已取消，请重新登录");
    });
  }

  async inspect(project: string, server: PiServer, revision: number) {
    const key = project + "/" + server.name;
    const controller = new AbortController();
    this.probes.get(key)?.abort();
    this.probes.set(key, controller);
    let connection: McpConnection | undefined;
    try {
      connection = await this.open(project, server, controller.signal);
      const catalog = connection.catalog;
      controller.signal.throwIfAborted();
      this.db.save(project, revision, config => {
        const target = config.servers.find(item => item.name === server.name);
        if (!target || different(target, server)) throw unavailable();
        const old = this.catalog(project, server.name);
        target.tools = target.tools.filter(name => {
          const tool = catalog.tools.find(item => item.name === name);
          return tool && JSON.stringify(tool) === JSON.stringify(old?.tools.find(item => item.name === name));
        });
        this.db.writeSecret(project, server.name, "catalog", JSON.stringify(catalog));
      });
    } finally {
      if (this.probes.get(key) === controller) this.probes.delete(key);
      await connection?.close();
    }
  }

  secrets(project: string, server: PiServer) {
    const token = this.db.secret(project, server.name, "token");
    const oauth = this.db.secret(project, server.name, "oauth");
    const tokens = oauth && JSON.parse(oauth)?.tokens;
    return [token, tokens?.access_token, tokens?.refresh_token].filter((value): value is string => !!value)
      .flatMap(value => [value, JSON.stringify(value).slice(1, -1)]);
  }

  async open(project: string, server: PiServer, lifetime: AbortSignal): Promise<McpConnection> {
    if (server.exposure === "hidden" || this.web.mode() === "off") throw offline();
    const key = project + "/" + server.name;
    const signal = AbortSignal.any([lifetime, this.web.signal()]);
    signal.throwIfAborted();
    const target = server.transport;
    const client = new McpClient({
      name: "Agent-Devdesk", version: piVersion, connectTimeoutMs: 8_000, requestTimeoutMs: 15_000,
    });
    const auth = target.type === "http" && target.auth === "oauth"
      ? this.login.auth(project, server.name, target.url, signal) : undefined;
    const token = target.type === "http" && target.auth === "bearer" ? this.db.secret(project, server.name, "token") : undefined;
    const transport = target.type === "stdio" ? new StdioTransport({
      command: target.command, args: target.args, cwd: tmpdir(), inheritEnv: false,
      env: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", HOME: homedir(), LANG: "en_US.UTF-8" },
      stderr: "pipe", maxMessageBytes: 2_000_000, maxStderrBytes: 4096, closeTimeoutMs: 1000,
    }) : new StreamableHttpTransport({
      url: target.url, fetch: this.web.fetch, authProvider: auth, maxMessageBytes: 2_000_000,
      headers: token ? { Authorization: "Bearer " + token } : undefined,
    });
    let closing: Promise<void> | undefined;
    const close = () => {
      if (closing) return closing;
      signal.removeEventListener("abort", abort);
      closing = Promise.allSettled([client.close(), auth?.settled()]).then(() => { this.closing.delete(closing!); });
      this.closing.add(closing);
      return closing;
    };
    const abort = () => { void close(); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      const info = await client.connect(transport);
      signal.throwIfAborted();
      const [tools, resources, templates] = await Promise.all([
        info.capabilities.tools ? client.listTools({ signal, timeoutMs: 8_000 }) : [],
        info.capabilities.resources ? client.listResources({ signal, timeoutMs: 8_000 }) : [],
        info.capabilities.resources ? client.listResourceTemplates({ signal, timeoutMs: 8_000 }) : [],
      ]);
      const keys = this.secrets(project, server);
      const catalog: Catalog = {
        version: cleanText(info.serverInfo.version, keys).slice(0, 64),
        tools: tools.filter(tool => tool.name.length <= 128 && isMcpInputSchemaDeclarable(tool.inputSchema)).slice(0, 128)
          .map(({ name, description, inputSchema, annotations }) => ({
            name, description: cleanText(description ?? name, keys).slice(0, 1024),
            inputSchema: normalizeMcpInputSchema(inputSchema), readOnly: annotations?.readOnlyHint === true,
          })),
        resourceCount: resources.length, templateCount: templates.length,
      };
      const text = JSON.stringify(catalog);
      if (text.length > 512_000 || new Set(catalog.tools.map(tool => tool.name)).size !== catalog.tools.length ||
        keys.some(secret => text.includes(secret))) throw unavailable();
      signal.throwIfAborted();
      this.errors.delete(key);
      return { client, catalog, resources, templates, close };
    } catch {
      await close();
      signal.throwIfAborted();
      this.errors.set(key, unavailable().message);
      throw unavailable();
    }
  }
}
