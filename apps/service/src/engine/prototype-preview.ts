import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { extname } from "node:path";
import type { ProjectAccess } from "./project-runtime.js";
import { prototypeTypes, type PrototypeFile } from "./prototype-files.js";
import { AppError } from "./store.js";

export function servedPrototype(file: PrototypeFile, inline = false, directory = "'self'") {
  const nonce = randomBytes(16).toString("base64");
  const rules = (source: string) => inline
    ? "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'"
    : `default-src 'none'; script-src ${source} 'nonce-${nonce}'; style-src ${source} 'unsafe-inline'; img-src ${source} data:; font-src ${source}; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'`;
  const index = file.name === "index.html";
  const headers = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "sandbox allow-scripts; " + (index ? rules(directory) : "default-src 'none'"),
    "Content-Type": prototypeTypes[extname(file.name).toLowerCase()]! + (index ? "; charset=utf-8" : ""),
  };
  if (!index) return { headers, body: file.bytes };
  // The preview bridge exists only in the served response. The exported
  // document runs independently; its authored doctype stays in first position.
  // A reverse proxy can change both origin and scheme. Bind the stricter
  // subresource policy to the document's real URL, before authored markup.
  const directoryPolicy = JSON.stringify(rules("DIRECTORY"));
  const bridge = `<script nonce="${nonce}">(() => {
    const policy = document.createElement("meta");
    policy.httpEquiv = "Content-Security-Policy";
    policy.content = ${directoryPolicy}.replaceAll("DIRECTORY", new URL(".", location.href).href);
    document.head.append(policy);

    let view = {};
    try { view = JSON.parse(decodeURIComponent(location.hash.slice(1))); } catch {}
    window.piPreview = {
      view,
      setView(value) {
        this.view = value;
        parent.postMessage({ type: "pidone-preview-view", view: value }, "*");
      },
    };
    addEventListener("keydown", (event) => {
      if (event.isTrusted && event.key === "Escape")
        parent.postMessage({ type: "pidone-preview-escape" }, "*");
    });

    let reported = false;
    let observer;
    function report(type) {
      if (reported) return;
      reported = true;
      observer?.disconnect();
      removeEventListener("error", startupError, true);
      removeEventListener("unhandledrejection", fail);
      parent.postMessage({ type }, "*");
    }
    function fail() { report("pidone-preview-error"); }
    function startupError({ target, isTrusted, message }) {
      // Undelivered resize notifications can be retried during the next rendering update.
      if (
        target === window && isTrusted &&
        message === "ResizeObserver loop completed with undelivered notifications."
      ) return;
      if (target === window || target?.matches?.('script, link[rel~="stylesheet"], img, image')) fail();
    }
    addEventListener("error", startupError, true);
    addEventListener("unhandledrejection", fail);

    function checkContent() {
      const body = document.body;
      if (!body?.getClientRects().length) return;
      const visible = (element) => {
        const bounds = element.getBoundingClientRect();
        return bounds.width > 0 && bounds.height > 0 &&
          (element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) ??
            getComputedStyle(element).visibility === "visible");
      };
      if ((visible(body) && body.innerText.trim()) ||
          Array.from(body.querySelectorAll("img, svg, canvas, button, input, select, textarea, hr, progress, meter")).some(visible))
        report("pidone-preview-ready");
    }

    addEventListener("load", () => {
      if (reported) return;
      observer = new MutationObserver(checkContent);
      observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
      checkContent();
    }, { once: true });
  })();</script>`;
  const body = file.bytes.toString("utf8")
    .replace(/^(\s*(?:<!--[\s\S]*?-->\s*)*(?:<!doctype[^>]*>)?)/i, (_, prefix) => prefix + bridge);
  return { headers, body };
}

// Frames and detached tabs cannot add desktop Authorization headers. Only an
// authenticated action can mint an opaque, short-lived, single-snapshot URL.
// This listener never serves a filesystem path, proxy, or workbench API.
type Ticket = { files: Map<string, PrototypeFile>; inline: boolean; revoke: () => void }
export class PreviewHost {
  private tickets = new Map<string, Ticket>();
  private bytes = 0;
  private origin?: Promise<string>;
  private closed = false;
  private server = createServer((req, res) => {
    const path = req.url?.split("?")[0];
    const match = /^\/([a-f0-9]{48})\/(.+)$/.exec(path ?? "");
    const ticket = match && this.tickets.get(match[1]!);
    let file: PrototypeFile | undefined;
    if (match && ticket) {
      try { file = ticket.files.get(decodeURIComponent(match[2]!)); }
      catch { /* malformed paths are unavailable */ }
    }
    const host = "127.0.0.1:" + req.socket.localPort;
    if (!file || !match || !ticket || req.headers.host !== host ||
        (req.method !== "GET" && req.method !== "HEAD") ||
        (req.headers.origin && req.headers.origin !== "null" && req.headers.origin !== "http://" + host)) {
      res.writeHead(404, { "Cache-Control": "no-store" }).end();
      return;
    }
    const directory = "http://" + host + "/" + match[1] + "/";
    const { headers, body } = servedPrototype(file, ticket.inline, directory);
    if (req.headers.origin === "null" && file.name !== "index.html") {
      res.setHeader("Access-Control-Allow-Origin", "null");
    }
    res.writeHead(200, headers).end(body);
  });

  constructor(private projects: ProjectAccess) {}

  private listen() {
    return new Promise<string>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        const address = this.server.address();
        if (!address || typeof address === "string") return reject(new Error("预览服务未启动"));
        resolve("http://127.0.0.1:" + address.port);
      });
    }).catch(error => { this.origin = undefined; throw error; });
  }

  async publish(projectId: string, runtimeId: string, files: PrototypeFile[], inline = false) {
    if (this.closed) throw new AppError(409, "PREVIEW_CLOSED", "预览服务已停止");
    const origin = await (this.origin ??= this.listen());
    const lease = this.projects.acquire(projectId, false);
    if (this.closed || lease.runtimeId !== runtimeId) {
      lease.release();
      throw new AppError(409, "PREVIEW_CLOSED", "项目已停止或重新打开");
    }
    const token = randomBytes(24).toString("hex");
    const size = files.reduce((sum, file) => sum + file.bytes.length, 0);
    while (this.tickets.size && (this.tickets.size >= 128 || this.bytes + size > 64 * 1024 * 1024)) {
      this.tickets.values().next().value!.revoke();
    }
    const revoke = () => {
      if (!this.tickets.delete(token)) return;
      clearTimeout(timer);
      this.bytes -= size;
      lease.release();
    };
    const ttl = 5 * 60 * 1000;
    const timer = setTimeout(revoke, ttl).unref();
    this.tickets.set(token, { files: new Map(files.map(file => [file.name, file])), inline, revoke });
    this.bytes += size;
    lease.onStop(revoke);
    return { url: origin + "/" + token + "/index.html", expiresAt: Date.now() + ttl };
  }

  async close() {
    this.closed = true;
    for (const ticket of this.tickets.values()) ticket.revoke();
    if (!this.origin) return;
    await this.origin.catch(() => {});
    if (this.server.listening) await new Promise<void>(resolve => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }
}
