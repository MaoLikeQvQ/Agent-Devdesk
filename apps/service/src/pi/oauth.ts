import {
  completeMcpSignIn, createMcpAuthProvider, listenForLoopbackSignIn,
  startMcpSignIn, waitForLoopbackSignIn,
  type McpOAuthServerStore, type McpOAuthState, type OAuthChallenge,
} from "@earendil-works/pi-mcp/oauth";
import type { PiServer } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import { parsePublicUrl, type WebAccessService } from "../web-access/index.js";
import type { PiStore } from "./store.js";

export function publicHttps(raw: string) {
  const url = parsePublicUrl(raw);
  if (url.protocol !== "https:") throw new AppError(400, "MCP_HTTPS", "远程 MCP 服务和授权地址需要公网 HTTPS");
  return url.href;
}

// The application owns the sole writer for this data directory. Serialise refreshes across its sessions.
export class McpLogin {
  private pending = new Map<string, AbortController>();
  private locks = new Map<string, Promise<void>>();
  private challenges = new Map<string, OAuthChallenge>();
  constructor(private db: PiStore, private web: WebAccessService) {}

  private state(project: string, name: string) {
    const raw = this.db.secret(project, name, "oauth");
    return raw ? JSON.parse(raw) as McpOAuthState : undefined;
  }

  active(project: string, name: string) { return this.pending.has(project + "/" + name); }
  signedIn(project: string, server: PiServer) {
    if (server.transport.type !== "http" || server.transport.auth === "none") return false;
    return server.transport.auth === "bearer" ? !!this.db.secret(project, server.name, "token")
      : !!this.state(project, server.name)?.tokens;
  }

  private client(project: string, name: string, serverUrl: string, signal: AbortSignal) {
    const key = project + "/" + name;
    const locks = this.locks;
    const store: McpOAuthServerStore = {
      load: () => { signal.throwIfAborted(); return this.state(project, name); },
      save: state => {
        signal.throwIfAborted();
        if (state.serverUrl !== serverUrl) throw new Error("MCP 登录地址已改变");
        this.db.writeSecret(project, name, "oauth", JSON.stringify(state));
      },
      async withRefreshLock(fn) {
        const previous = locks.get(key);
        let release!: () => void;
        const current = new Promise<void>(resolve => { release = resolve; });
        locks.set(key, current);
        try { await previous; signal.throwIfAborted(); return await fn(); }
        finally { release(); if (locks.get(key) === current) locks.delete(key); }
      },
    };
    return {
      serverUrl, store, clientName: "Agent-Devdesk", settings: {},
      fetch: (url: string | URL, init?: RequestInit) => this.web.fetch(publicHttps(String(url)), {
        ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
      }),
    };
  }

  auth(project: string, name: string, url: string, signal: AbortSignal) {
    return createMcpAuthProvider({
      ...this.client(project, name, url, signal), settings: () => ({}),
      onChallenge: challenge => { if (!signal.aborted) this.challenges.set(project + "/" + name, challenge); },
    });
  }

  async begin(project: string, name: string, url: string, finished: (ok: boolean) => void) {
    const key = project + "/" + name;
    if (this.pending.has(key)) throw new AppError(409, "MCP_LOGIN_BUSY", "已有登录正在进行");
    const controller = new AbortController();
    this.pending.set(key, controller);
    const signal = AbortSignal.any([this.web.signal(), controller.signal, AbortSignal.timeout(180_000)]);
    const client = this.client(project, name, url, signal);
    let listener: Awaited<ReturnType<typeof listenForLoopbackSignIn>> | undefined;
    const finish = async (ok: boolean) => {
      if (this.pending.get(key) === controller) {
        this.pending.delete(key);
        finished(ok);
      }
      await listener?.callback.close().catch(() => {});
    };
    try {
      signal.throwIfAborted();
      listener = await listenForLoopbackSignIn(client);
      const options = { ...client, redirectUrl: listener.redirectUrl, challenge: this.challenges.get(key), signal };
      const authorization = await startMcpSignIn(options);
      if (authorization.kind === "authorized") { await finish(true); return; }
      const link = publicHttps(authorization.authorizationUrl);
      signal.throwIfAborted();
      void waitForLoopbackSignIn({ callback: listener.callback, authorization, signal })
        .then(response => completeMcpSignIn({ ...options, authorization, response }))
        .then(() => finish(true), () => finish(false));
      return link;
    } catch {
      await finish(false);
      throw new AppError(502, "MCP_LOGIN_FAILED", "无法启动登录，请检查服务的 OAuth 支持和联网设置");
    }
  }

  cancel(project?: string) {
    for (const [key, controller] of this.pending) {
      if (project && !key.startsWith(project + "/")) continue;
      this.pending.delete(key);
      controller.abort();
    }
    for (const key of this.challenges.keys()) if (!project || key.startsWith(project + "/")) this.challenges.delete(key);
  }
}
