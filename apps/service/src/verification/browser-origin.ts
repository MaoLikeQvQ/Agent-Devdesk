import { createServer, request as requestHttp, type IncomingHttpHeaders } from 'node:http';
import { connect, type Socket } from 'node:net';

export function previewUrl(value: string, relativeTo?: URL): URL {
  let url: URL;
  try {
    url = new URL(value, relativeTo);
  } catch {
    throw new Error('浏览器跳转地址无效');
  }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!local || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || (relativeTo && url.origin !== relativeTo.origin)) {
    throw new Error('浏览器验收只允许访问预览服务的同一来源');
  }
  return url;
}

export async function startPreviewProxy(anchor: URL): Promise<{ url: string; close(): Promise<void> }> {
  const port = Number(anchor.port || (anchor.protocol === 'https:' ? 443 : 80));
  const host = anchor.hostname.replace(/^\[(.*)\]$/, '$1');
  const sockets = new Set<Socket>();
  const server = createServer((incoming, outgoing) => {
    let url: URL;
    try {
      url = previewUrl(incoming.url ?? '', anchor);
      if (anchor.protocol !== 'http:' || !incoming.url?.startsWith('http://')) throw new Error('Invalid HTTP proxy request');
    } catch {
      outgoing.writeHead(403).end('Preview origin required');
      return;
    }
    const headers: IncomingHttpHeaders = { ...incoming.headers, host: anchor.host };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const upstream = requestHttp({
      host, port, path: url.pathname + url.search, method: incoming.method, headers,
    }, response => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.on('error', error => outgoing.destroy(error));
      response.pipe(outgoing);
    });
    upstream.on('error', () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    outgoing.on('close', () => upstream.destroy());
    incoming.pipe(upstream);
  });
  // Chromium follows redirects without re-running Playwright's route handler.
  // This tunnel applies the same host and port restriction to every network connection.
  server.on('connect', (request, client, head) => {
    if (request.url !== `${anchor.hostname}:${port}`) {
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const upstream = connect({ host, port });
    client.on('error', () => upstream.destroy());
    client.on('close', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const address = await new Promise<{ port: number }>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      const address = server.address();
      if (address && typeof address !== 'string') resolve(address);
      else reject(new Error('无法启动浏览器验收代理'));
    });
  });
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      for (const socket of sockets) socket.destroy();
    }),
  };
}
