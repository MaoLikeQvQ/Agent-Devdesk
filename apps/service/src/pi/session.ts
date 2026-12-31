import {
  createToolSearchExtension, type AgentSession, type InlineExtension, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { PiControls, PiRole, PiScope, PiToolInfo } from "@agent-devdesk/contracts";
import type { PiCapabilities } from "./service.js";
import type { ImageConnection } from "../media/access.js";
import { codeModeTool } from "./code-mode.js";
import { mcpTools } from "./mcp-tools.js";
import { keyOf, piVersion } from "./store.js";

const sdkTools = new Set(["ls", "find", "read", "write", "grep", "edit", "bash", "codemode", "tool_search"]);
const media = ["media_catalog", "generate_image", "edit_image", "generate_gif"];
function toolInfo(name: string, state: PiToolInfo["state"], reason?: string): PiToolInfo {
  const source = name.startsWith("mcp__") ? "MCP" : name.startsWith("web_") ? "Web"
    : media.includes(name) ? "Media" : sdkTools.has(name) ? "Pi" : "Devdesk";
  return { name, state, source, version: source === "Pi" || source === "MCP" ? piVersion : "0.1.0", reason };
}

export class SessionCapabilities {
  readonly tools: ToolDefinition[] = [];
  readonly controls: PiControls;
  readonly project: string;
  readonly revision: string;
  readonly factories: InlineExtension[] = [];
  readonly names: string[] = [];
  readonly deferred = new Set<string>();
  private readonly stop = new AbortController();
  private live?: AgentSession;
  private readonly versions = new Map<string, string>();
  private readonly blocked: PiToolInfo[] = [];
  get closed() { return this.stop.signal.aborted; }
  private unsubscribe?: () => void;

  constructor(private owner: PiCapabilities, readonly scope: PiScope, readonly role: PiRole, connection?: ImageConnection) {
    const project = this.project = keyOf(scope);
    this.revision = owner.signature(project);
    const { controls, servers } = owner.db.read(project);
    this.controls = controls;
    const lifetime = this.stop.signal;
    const network = owner.web.mode() !== "off";
    const web = network && controls.webRoles.includes(role);
    const scripts = controls.codeRoles.includes(role);
    const allowMedia = role === "main" && controls.media;
    const grants = new Set<string>();
    if (web) {
      for (const tool of owner.web.tools({ ...scope, signal: lifetime }, usage => owner.db.record(project, role, usage))) {
        this.tools.push(tool);
        grants.add(tool.name);
      }
    }
    for (const name of ["web_search", "web_fetch"]) {
      if (!grants.has(name)) this.blocked.push(toolInfo(name, "blocked",
        !network ? "联网已关闭" : !web ? "角色未授权" : "搜索供应商未配置"));
    }
    if (!web) this.blocked.push(toolInfo("browser", "blocked", network ? "角色未授权" : "联网已关闭"));
    if (allowMedia) this.tools.push(...owner.media.tools(scope, connection, lifetime));
    else this.blocked.push(...media.map(name => toolInfo(name, "blocked", "当前角色未获媒体权限")));
    if (network && scope.projectId) {
      const taken = new Set<string>();
      for (const server of servers) {
        const version = owner.mcp.catalog(project, server.name)?.version;
        for (const tool of mcpTools(owner.mcp, project, scope.sessionId, role, server, lifetime, taken, grants)) {
          this.tools.push(tool);
          if (version) this.versions.set(tool.name, version);
          if (tool.exposure === "deferred") this.deferred.add(tool.name);
        }
      }
    }
    if (scripts) this.tools.push(codeModeTool(grants, lifetime));
    else this.blocked.push(toolInfo("codemode", "blocked", "角色未授权"));
    for (const tool of this.tools) {
      const execute = tool.execute.bind(tool);
      tool.execute = (id, args, signal, ...rest) => {
        lifetime.throwIfAborted();
        const combined = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
        return execute(id, args, combined, ...rest);
      };
      this.names.push(tool.name);
    }
    if (this.deferred.size) {
      this.names.push("tool_search");
      this.factories.push({ name: "devdesk-discovery", hidden: true, factory: createToolSearchExtension() });
    } else this.blocked.push(toolInfo("tool_search", "blocked", "没有授权的按需工具"));
    this.factories.push(pi => {
      pi.on("session_shutdown", () => this.close());
      pi.on("tool_call", event => {
        if (this.stop.signal.aborted && (this.names.includes(event.toolName) || event.toolName === "browser"))
          return { block: true, reason: "工具授权已更新，请在下一轮重新调用" };
        if (event.toolName.startsWith("mcp__") && !this.names.includes(event.toolName))
          return { block: true, reason: "该服务未授权给当前角色" };
      });
      if (web && owner.web.mode() === "always") {
        pi.on("before_agent_start", event => ({
          systemPrompt: event.systemPrompt + "\n用户已选择优先联网。需要外部事实时先用 web_search 查询公开资料，再用 web_fetch 核对原文，回答附原始链接。避免外发本地资料或对话原文。",
        }));
      }
    });
  }

  filter(tools: ToolDefinition[]) {
    const existing = tools.filter(tool => tool.name !== "browser" || (this.owner.web.mode() !== "off" && this.controls.webRoles.includes(this.role)));
    const names = new Set(existing.map(tool => tool.name));
    if (this.names.some(name => names.has(name)) || existing.some(tool => tool.name.startsWith("mcp__")))
      throw new Error("会话工具名称与已注册工具冲突");
    return existing;
  }

  bind(session: AgentSession, allowed: readonly string[]) {
    if (this.owner.signature(this.project) !== this.revision) {
      this.close();
      throw new Error("工具设置已更新，请重新发送消息");
    }
    const trusted = new Set(allowed);
    for (const extension of session.resourceLoader.getExtensions().extensions) {
      for (const { definition } of extension.tools.values()) {
        const name = definition.name;
        if (name === "tool_search" && extension.path === "<inline:devdesk-discovery>") continue;
        if (trusted.has(name) || name.startsWith("mcp__") || name === "tool_search")
          throw new Error("扩展工具名与工作台授权工具冲突，请检查扩展包");
      }
    }
    const declared = session.getActiveToolNames().filter(name => trusted.has(name) && !this.deferred.has(name));
    if (declared.length !== session.getActiveToolNames().length) session.setActiveToolsByName(declared);
    // The SDK keeps non-selected MCP extensions registered for discovery. Only our own
    // approved catalog may be exposed, including after an extension reload.
    const collision = session.getAllTools().find(tool =>
      (tool.name.startsWith("mcp__") || tool.exposure === "deferred" || tool.exposure === "codemode") &&
      !trusted.has(tool.name));
    if (collision) throw new Error("扩展声明了未授权的按需工具，请检查扩展包");
    this.live = session;
    this.owner.open(this);
    const collect = () => {
      if (this.closed) return;
      const active = new Set(session.getActiveToolNames());
      const rows = session.getAllTools().filter(tool => trusted.has(tool.name))
        .map(tool => {
          const row = toolInfo(tool.name, active.has(tool.name) ? "active" : this.deferred.has(tool.name) ? "deferred" : "blocked");
          row.version = this.versions.get(tool.name) ?? row.version;
          return row;
        });
      this.owner.capture(this, [...rows, ...this.blocked.filter(item => !rows.some(row => row.name === item.name))]);
    };
    collect();
    this.unsubscribe = session.subscribe(event => {
      if (event.type === "turn_start" || event.type === "tool_execution_end" && event.toolName === "tool_search") collect();
      if (event.type === "entry_appended" && event.entry.type === "usage" && event.entry.kind === "cache_warm") {
        const { provider, model, usage } = event.entry;
        this.owner.db.record(this.project, this.role, { sessionId: this.scope.sessionId, provider, model, tool: "cache_warm",
          status: "ok", durationMs: 0, costUsd: usage.cost.total || undefined });
      }
    });
  }

  close() {
    if (this.stop.signal.aborted) return;
    this.stop.abort();
    this.unsubscribe?.();
    if (this.live && this.controls.cacheWarming !== "off") this.live.setCacheWarmingMode("off");
    this.live = undefined;
    this.owner.release(this);
  }
}

const closing = new WeakMap<AgentSession, Promise<void>>();
/** AgentSession.dispose alone invalidates the runner before its shutdown hooks have run. */
export function closePiSession(session: AgentSession) {
  const existing = closing.get(session);
  if (existing) return existing;
  const finish = async () => {
    try {
      if (session.isStreaming) await session.abort();
      const runner = session.extensionRunner;
      if (runner?.hasHandlers("session_shutdown")) await runner.emit({ type: "session_shutdown", reason: "quit" });
    } finally { session.dispose(); }
  };
  const task = finish();
  closing.set(session, task);
  return task;
}

// Pi calls the "started" callback after marking the session busy but before the
// agent's try/finally. A thrown handoff there would permanently strand waitForIdle.
// Return control to Pi, cancel before transport and propagate the original failure
// once it has emitted agent_settled. Other outcomes have no active run to unwind.
export async function promptPiSession(session: AgentSession, text: string, options: NonNullable<Parameters<AgentSession["prompt"]>[1]>) {
  const handoff = options.preflightResult;
  if (!handoff) return session.prompt(text, options);
  let failed: { error: unknown } | undefined;
  try {
    await session.prompt(text, { ...options, preflightResult(outcome) {
      if (outcome !== "started") return handoff(outcome);
      try { handoff(outcome); }
      catch (error) {
        failed = { error };
        void session.abort().catch(() => {});
      }
    } });
  } catch (error) {
    if (!failed) throw error;
  }
  if (failed) throw failed.error;
}
