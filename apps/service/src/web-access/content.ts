import { Parser } from "htmlparser2";
import type { WebSource } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import { cleanText, publicPage } from "./privacy.js";

const ignored = new Set(["script", "style", "svg", "template", "iframe", "noscript", "nav", "footer", "form", "canvas", "object"]);
const blocks = /^(?:article|main|aside|header|pre|p|li|h[1-6]|br|hr|div|section|tr|td|th|blockquote|dd|dt|figure)$/;
const textTypes = /^(?:text\/(?:plain|html|markdown|xml|csv)|application\/(?:json|xhtml\+xml|xml|rss\+xml|atom\+xml))$/i;

function normalize(parts: string[]) {
  return parts.join("").replace(/[^\S\n]+/g, " ").replace(/ *\n[ \n]*/g, "\n").trim();
}

function article(html: string) {
  const title: string[] = [], text: string[] = [], main: string[] = [];
  let depth = 0, skip = 0, heading = 0, content = 0;
  function append(value: string) {
    if (skip) return;
    if (heading) title.push(value);
    else {
      text.push(value);
      if (content) main.push(value);
    }
  }
  const parser = new Parser({
    onopentag(name, attrs) {
      depth++;
      if (depth > 256) throw new AppError(422, "WEB_DEPTH", "网页结构过深，无法提取正文");
      if (skip) return;
      if (ignored.has(name) || "hidden" in attrs || attrs["aria-hidden"] === "true" ||
          /(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(attrs.style ?? "")) {
        skip = depth;
        return;
      }
      if (!heading && name === "title") heading = depth;
      if (!content && (name === "main" || name === "article" || attrs.role === "main")) content = depth;
      if (blocks.test(name)) append("\n");
    },
    ontext: append,
    onclosetag(name) {
      if (blocks.test(name)) append("\n");
      if (skip === depth) skip = 0;
      if (heading === depth) heading = 0;
      if (content === depth) content = 0;
      depth--;
    },
  });
  parser.end(html);
  return { title: normalize(title), text: normalize(main) || normalize(text) };
}

export function snippet(value: string, limit: number, keys: string[]) {
  // The provider response is byte-limited. Parse it before trimming so markup cannot split a secret.
  const text = /[<&]/.test(value) ? article(value).text : value;
  return cleanText(text, keys).replace(/\s+/g, " ").trim().slice(0, limit);
}

export async function boundedText(response: Response, signal: AbortSignal, limit: number) {
  const tooLarge = () => new AppError(413, "WEB_SIZE", "返回内容过大，请改用更小的页面");
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw tooLarge();
      chunks.push(value);
    }
    signal.throwIfAborted();
    const encoding = response.headers.get("content-type")?.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ?? "utf-8";
    let decoder: TextDecoder;
    try { decoder = new TextDecoder(encoding); } catch { decoder = new TextDecoder(); }
    return decoder.decode(Buffer.concat(chunks, bytes));
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}

export interface PageInput { url: string; maxChars?: number; offset?: number }

export async function fetchPage(
  { url, maxChars = 8_000, offset = 0 }: PageInput,
  keys: string[], request: typeof fetch, signal: AbortSignal,
) {
  let target = publicPage(url, keys);
  for (let hops = 0; ; hops++) {
    signal.throwIfAborted();
    const response = await request(target, {
      redirect: "manual", signal, credentials: "omit",
      headers: { Accept: "text/html,text/plain,text/markdown,application/json,application/xml", "Accept-Encoding": "identity" },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (hops >= 3 || !location || !URL.canParse(location, target)) {
        throw new AppError(502, "WEB_REDIRECT", "网页跳转无效或次数过多");
      }
      const next = publicPage(new URL(location, target).href, keys);
      if (target.protocol === "https:" && next.protocol !== "https:") {
        throw new AppError(403, "WEB_DOWNGRADE", "禁止从 HTTPS 降级到 HTTP");
      }
      target = next;
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new AppError(502, "WEB_HTTP", "读取网页失败，HTTP " + response.status);
    }
    const type = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
    if (!textTypes.test(type)) {
      await response.body?.cancel();
      throw new AppError(422, "WEB_FORMAT", "仅支持读取 HTML、Markdown、纯文本、JSON、CSV 和 XML");
    }
    const raw = await boundedText(response, signal, 2 * 1024 * 1024);
    const parsed = /html|xml/i.test(type) ? article(raw) : { title: "", text: raw.trim() };
    if (!parsed.text) throw new AppError(422, "WEB_EMPTY", "未提取到网页正文，动态网页可使用浏览器查看");
    // Contents must be redacted before slicing so a continuation cannot return half of a credential.
    const text = cleanText(parsed.text, keys);
    if (offset >= text.length) throw new AppError(400, "WEB_OFFSET", "读取位置超出网页正文长度");
    const source: WebSource = {
      title: cleanText(parsed.title, keys).replace(/\s+/g, " ").slice(0, 200) || target.hostname,
      url: target.href, retrievedAt: new Date().toISOString(), tool: "web_fetch", provider: "direct",
    };
    let end = offset + maxChars;
    if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1]!)) end--;
    const value = {
      ...source, offset, text: text.slice(offset, end),
      ...(end < text.length ? { nextOffset: end } : {}),
    };
    return { value, sources: [source] };
  }
}
