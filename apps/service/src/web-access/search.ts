import { z } from "zod";
import type { WebSource } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import { boundedText, snippet } from "./content.js";
import { publicPage, publicText } from "./privacy.js";
import { searchPublicExa } from "./public-exa.js";
import type { Settings } from "./store.js";

const responseSchema = z.object({
  results: z.array(z.unknown()).max(1000),
  costDollars: z.object({ total: z.number().nonnegative() }).nullish(),
  usage: z.object({ credits: z.number().nonnegative().optional() }).nullish(),
});
const resultSchema = z.object({
  url: z.string().min(1).max(4096),
  title: z.string().nullish(),
  content: z.string().nullish(),
  text: z.string().nullish(),
  highlights: z.array(z.string()).nullish(),
  publishedDate: z.string().max(100).nullish(),
});
export interface SearchInput { query: string; maxResults?: number }

function searchRequest(config: Settings, query: string, count: number): {
  url: string; headers: Record<string, string>; body: string;
} {
  switch (config.provider) {
    case "tavily":
      return {
        url: "https://api.tavily.com/search",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + config.tavily },
        body: JSON.stringify({ query, search_depth: "basic", max_results: count, include_usage: true }),
      };
    case "exa":
      return {
        url: "https://api.exa.ai/search",
        headers: { "Content-Type": "application/json", "x-api-key": config.exa },
        body: JSON.stringify({ query, numResults: count, contents: { highlights: true } }),
      };
    case "searxng":
      return {
        url: config.searxngUrl,
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ q: query, format: "json" }).toString(),
      };
    default:
      throw new AppError(409, "WEB_MISSING", "请先在联网设置中配置搜索服务");
  }
}

async function queryProvider(
  config: Settings, query: string, maxResults: number, request: typeof fetch, signal: AbortSignal,
): Promise<unknown> {
  const { provider } = config;
  if (provider === "exa-mcp") return searchPublicExa(query, maxResults, request, signal);
  const { url, headers, body } = searchRequest(config, query, maxResults);
  const response = await request(url, {
    method: "POST", headers: { ...headers, Accept: "application/json" },
    signal, redirect: "error", credentials: "omit", body,
  });
  if (!response.ok) {
    await response.body?.cancel();
    const reason = provider === "searxng" && response.status === 403 ? "，请确认实例已允许 JSON 输出" :
      [401, 403].includes(response.status) ? "，请检查凭据及访问权限" :
      response.status === 429 ? "，请稍后再试或检查配额" : "";
    throw new AppError(502, "WEB_SEARCH_HTTP", "搜索请求失败，HTTP " + response.status + reason);
  }
  const text = await boundedText(response, signal, 1024 * 1024);
  try { return JSON.parse(text); } catch { throw malformed(); }
}

const malformed = () => new AppError(502, "WEB_SEARCH_FORMAT", "搜索服务返回格式异常，请检查服务地址及 JSON 支持");

export async function searchWeb(
  { query, maxResults = 5 }: SearchInput,
  config: Settings, request: typeof fetch, signal: AbortSignal, recordCost: (usd: number) => void,
) {
  const keys = [config.tavily, config.exa];
  publicText(query, keys);
  const { provider } = config;
  if (provider === "none") throw new AppError(409, "WEB_MISSING", "请先配置搜索服务");
  const input = await queryProvider(config, query, maxResults, request, signal);
  const parsed = responseSchema.safeParse(input);
  if (!parsed.success) throw malformed();
  // A billed search remains chargeable even if every result fails the public-URL filter.
  if (provider === "exa" && parsed.data.costDollars) recordCost(parsed.data.costDollars.total);
  const retrievedAt = new Date().toISOString();
  const sources: WebSource[] = [];
  const results = [];
  const seen = new Set<string>();
  for (const item of parsed.data.results) {
    if (sources.length >= maxResults) break;
    const hit = resultSchema.safeParse(item);
    if (!hit.success) continue;
    let page: URL;
    try { page = publicPage(hit.data.url, keys); } catch { continue; }
    if (seen.has(page.href)) continue;
    const { title, content, text, highlights, publishedDate } = hit.data;
    const source: WebSource = {
      url: page.href, title: snippet(title ?? "", 200, keys) || page.hostname,
      retrievedAt, provider, tool: "web_search",
    };
    const excerpt = snippet(content || highlights?.join(" ") || text || "", 600, keys);
    const publishedAt = publishedDate && Date.parse(publishedDate);
    results.push({ ...source, snippet: excerpt, ...(typeof publishedAt === "number" && Number.isFinite(publishedAt) ?
      { publishedAt: new Date(publishedAt).toISOString() } : {}) });
    seen.add(page.href);
    sources.push(source);
  }
  if (parsed.data.results.length && !results.length) {
    throw new AppError(502, "WEB_SEARCH_EMPTY", "搜索结果中没有可安全使用的公开链接");
  }
  const credits = provider === "tavily" ? parsed.data.usage?.credits : undefined;
  return { value: { provider, retrievedAt, results, credits }, sources };
}
