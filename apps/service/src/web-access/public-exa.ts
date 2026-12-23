import { McpClient, McpHttpError, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import { AppError } from "../domain/domain.js";

const endpoint = "https://mcp.exa.ai/mcp";
const quota = () => new AppError(429, "WEB_SEARCH_LIMIT", "Exa 公共搜索已达调用限额，请稍后再试或在设置中另选服务");
const unavailable = () => new AppError(502, "WEB_SEARCH_PUBLIC", "Exa 公共搜索暂不可用，请稍后再试或在设置中另选服务");

// Exa's hosted tool currently returns text blocks with Title/URL headers. Treat the
// text as untrusted data and pass it through the same URL and snippet filters as JSON hits.
function parseBlocks(text: string) {
  const lines = text.replace(/\r\n/g, "\n");
  const headers = [...lines.matchAll(/^Title:[ \t]*([^\n]{0,2048})\nURL:[ \t]*(https?:\/\/[^\s]{1,4096})[ \t]*$/gmi)];
  return headers.slice(0, 100).map((match, i) => {
    const start = match.index + match[0].length;
    const body = lines.slice(start, headers[i + 1]?.index).trim();
    const publishedDate = body.match(/^Published:[ \t]*([^\n]{1,100})$/im)?.[1];
    const content = body.replace(/^(?:(?:Published|Author):[^\n]*\n)+(?:Text:[ \t]*)?/i, "").trim();
    return { title: match[1], url: match[2], publishedDate, content };
  });
}

/** A fixed search supplier. No account, project MCP permissions or other tools are forwarded. */
export async function searchPublicExa(query: string, numResults: number, request: typeof fetch, signal: AbortSignal) {
  signal.throwIfAborted();
  const client = new McpClient({ name: "Agent-Devdesk", version: "0.1.0", connectTimeoutMs: 6000, requestTimeoutMs: 12_000 });
  const transport = new StreamableHttpTransport({
    url: endpoint, maxMessageBytes: 1024 * 1024, openGetStream: false, reconnect: { maxRetries: 0 },
    fetch: (url, init) => {
      if (String(url) !== endpoint) throw unavailable();
      return request(url, {
        ...init, credentials: "omit", redirect: "error",
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      });
    },
  });
  try {
    await client.connect(transport);
    signal.throwIfAborted();
    const result = await client.callTool("web_search_exa", {
      query, numResults, objective: "Prioritize original sources. Return relevant passages and the original links.",
    }, { signal });
    const blocks = result.content.flatMap(item => item.type === "text" ? [item.text] : []);
    if (result.isError) {
      if (blocks.some(text => /rate[-_ ]?limit|too many requests|quota|\b429\b/i.test(text))) throw quota();
      throw unavailable();
    }
    const structured = result.structuredContent;
    if (structured && typeof structured === "object" && "results" in structured && Array.isArray(structured.results))
      return { results: structured.results };
    const results = blocks.flatMap(parseBlocks);
    if (!results.length && !blocks.every(block => /^no (?:search )?results(?: found)?[.!]?\s*$/i.test(block)))
      throw new AppError(502, "WEB_SEARCH_FORMAT", "无法核对 Exa 公共搜索返回的来源链接");
    return { results };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof AppError) throw error;
    if (error instanceof McpHttpError && error.status === 429) throw quota();
    throw unavailable();
  } finally {
    await client.close().catch(() => {});
  }
}
