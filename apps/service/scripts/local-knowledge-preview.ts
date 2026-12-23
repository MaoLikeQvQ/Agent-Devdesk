// pnpm --dir apps/service exec tsx scripts/local-knowledge-preview.ts
// Supply a private HOME, AGENT_DEVDESK_DATA_DIR and PORT. LOCAL_KNOWLEDGE_REMOTE=1
// selects the simulated remote configuration; the service transport stays offline.
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { join } from "node:path";

const port = Number(process.env.PORT);
if (!Number.isInteger(port) || port < 1024 || port > 65535 || [4311, 1420].includes(port)) {
  throw new Error("请分配独立的本机预览端口 PORT");
}
if (!process.env.HOME || !process.env.AGENT_DEVDESK_DATA_DIR) throw new Error("需要隔离的 HOME 及数据目录");
process.env.AGENT_DEVDESK_PORT = String(port);

const stop = Promise.withResolvers<void>();
process.once("SIGINT", () => stop.resolve());
process.once("SIGTERM", () => stop.resolve());
const remote = process.env.LOCAL_KNOWLEDGE_REMOTE === "1";
let outbound = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => {
  outbound++;
  throw new Error("隔离预览不允许外发");
};

// Resolve Vite and its plugins from the Web package, never from the service.
type Web = { middlewares: RequestListener; close(): Promise<void> };
const { createLocalWeb }: { createLocalWeb(cache: string): Promise<Web> } =
  await import(new URL("../../web/local-knowledge-vite.mjs", import.meta.url).href);
const { localKnowledgeFixture } = await import("../test/local-knowledge-fixture.js");
const fixture = await localKnowledgeFixture(remote);
try {
  const web = await createLocalWeb(join(fixture.root, "vite-cache"));
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const server = createServer((req, res) => {
    const { host, origin } = req.headers;
    const api = req.url?.startsWith("/api/");
    const mutating = req.method !== "GET" && req.method !== "HEAD";
    const site = req.headers["sec-fetch-site"];
    if (!host || !hosts.has(host) || (origin !== undefined && origin !== `http://${host}`) ||
        (api && mutating && !origin) || (api && site && site !== "same-origin" && site !== "none")) {
      res.writeHead(403).end();
      return;
    }
    if (!api) return web.middlewares(req, res);
    // Fastify trusts only desktop origins. Adapt just the verified same-origin
    // request; keep the random connection credential server-side. Forward the
    // original streams so SSE, disconnect and AbortController work normally.
    delete req.headers.origin;
    req.headers.authorization = fixture.headers.authorization;
    fixture.app.server.emit("request", req, res);
  });
  try {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    console.log(`合成本机问答 http://127.0.0.1:${port}/ (${remote ? "模拟远程模型" : "无模型"})`);
    await stop.promise;
  } finally {
    server.close();
    server.closeAllConnections(); // including open SSE responses
    await web.close();
  }
} finally {
  await fixture.close();
  globalThis.fetch = originalFetch;
  console.log(`服务端 fetch 外发尝试：${outbound}`);
  if (outbound) process.exitCode = 1;
}
