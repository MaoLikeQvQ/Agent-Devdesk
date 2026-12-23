import { createServer, request as requestHttp, type IncomingHttpHeaders } from "node:http";
import { connect, type Socket } from "node:net";
import { pinnedLookup, resolvePublicUrl } from "./network.js";

function headersForNextHop(input: IncomingHttpHeaders) {
  const headers = { ...input };
  const hopFields = ["connection", "proxy-connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailer", "transfer-encoding", "upgrade", ...(input.connection?.toLowerCase().split(",") ?? [])];
  for (const name of hopFields) delete headers[name.trim()];
  return headers;
}

async function destination(raw: string, signal: AbortSignal) {
  const { url, addresses } = await resolvePublicUrl(raw, signal);
  signal.throwIfAborted();
  const options = {
    host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
    lookup: pinnedLookup(url, addresses), autoSelectFamily: true, signal,
  };
  return { url, options };
}

// Chromium may follow redirects, spawn tabs and fetch subresources outside a page route.
// Validate the destination at each HTTP request or TLS tunnel, without decrypting login traffic.
export async function startPublicBrowserProxy() {
  const sockets = new Set<Socket>();
  const server = createServer((incoming, outgoing) => {
    const abort = new AbortController();
    incoming.once("error", () => abort.abort());
    outgoing.once("error", () => abort.abort());
    outgoing.once("close", () => abort.abort());
    const fail = (status: number) => {
      if (outgoing.headersSent) outgoing.destroy();
      else if (!outgoing.destroyed) outgoing.writeHead(status, { Connection: "close" }).end();
    };
    const raw = incoming.url;
    if (!raw?.startsWith("http://")) return fail(403);
    void destination(raw, abort.signal).then(({ url, options }) => {
      const upstream = requestHttp({
        ...options, agent: false, method: incoming.method, path: url.pathname + url.search,
        headers: { ...headersForNextHop(incoming.headers), host: url.host },
      }, response => {
        outgoing.writeHead(response.statusCode ?? 502, headersForNextHop(response.headers));
        response.on("error", () => outgoing.destroy());
        response.pipe(outgoing);
      });
      upstream.on("error", () => fail(502));
      upstream.setTimeout(30_000, () => upstream.destroy());
      incoming.pipe(upstream);
    }).catch(() => fail(403));
  });

  server.on("connect", (request, client, head) => {
    const abort = new AbortController();
    client.on("error", () => client.destroy());
    client.once("close", () => abort.abort());
    const deny = () => {
      if (!client.destroyed) client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    };
    if (!request.url || !/^(?:\[[\da-f:.]+\]|[a-z\d.-]+):[1-9]\d{0,4}$/i.test(request.url)) return deny();
    void destination("https://" + request.url + "/", abort.signal).then(({ options }) => {
      const upstream = connect(options);
      client.once("close", () => upstream.destroy());
      upstream.setTimeout(10_000, () => upstream.destroy());
      upstream.once("error", () => client.destroy());
      upstream.once("close", () => client.destroy());
      upstream.once("connect", () => {
        upstream.setTimeout(0);
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
    }).catch(deny);
  });
  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      const address = server.address();
      if (address && typeof address !== "string") resolve(address.port);
      else reject(new Error("无法启动会话浏览器代理"));
    });
  });
  return {
    url: "http://127.0.0.1:" + port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      for (const socket of sockets) socket.destroy();
    }),
  };
}
