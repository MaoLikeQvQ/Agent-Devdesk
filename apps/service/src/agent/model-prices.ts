import type { ModelPriceLookup } from "@agent-devdesk/contracts";
import { ModelInput } from "../domain/domain.js";

type Quote = NonNullable<ModelPriceLookup["match"]> & { hostname?: string };
export type PriceCatalog = { fetchedAt: number; quotes: Quote[] };
const catalogLifetimeMs = 24 * 60 * 60 * 1000;
const defaultHosts = new Map([
  ["openai", "api.openai.com"], ["anthropic", "api.anthropic.com"], ["google", "generativelanguage.googleapis.com"],
]);

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCatalog(data: unknown): PriceCatalog {
  const quotes: Quote[] = [];
  if (!object(data)) throw new Error("Models.dev 价格表格式无效");
  for (const [key, source] of Object.entries(data)) {
    if (!object(source) || !object(source.models)) continue;
    const provider = typeof source.id === "string" && source.id ? source.id : key;
    const hostname = typeof source.api === "string" && URL.canParse(source.api)
      ? new URL(source.api).hostname : defaultHosts.get(provider);
    for (const [name, model] of Object.entries(source.models)) {
      if (!object(model) || !object(model.cost)) continue;
      const modelId = typeof model.id === "string" && model.id ? model.id : name;
      const { input, output, cache_read, cache_write } = model.cost;
      const price = ModelInput.shape.pricing.safeParse({ input, output, cacheRead: cache_read, cacheWrite: cache_write });
      if (price.success && price.data) quotes.push({ provider, hostname, modelId, pricing: price.data });
    }
  }
  if (!quotes.length) throw new Error("Models.dev 未返回有效价格");
  return { fetchedAt: Date.now(), quotes };
}

function originalProvider(id: string) {
  if (/^(gpt-|chatgpt-|o[1-9](?:-|$)|codex-)/.test(id)) return "openai";
  if (id.startsWith("claude-")) return "anthropic";
  if (id.startsWith("gemini-")) return "google";
  if (id.startsWith("deepseek-")) return "deepseek";
  if (id.startsWith("grok-")) return "xai";
  if (id.startsWith("kimi-")) return "moonshotai";
}

function matchPrice(quotes: Quote[], modelId: string, hostname: string) {
  const id = modelId.trim().toLowerCase();
  const shortId = id.slice(id.lastIndexOf("/") + 1);
  const prefix = id.split("/")[0];
  const candidates = quotes.filter(quote => {
    const name = quote.modelId.toLowerCase();
    return name === id || name === shortId;
  });
  // A gateway can publish a distinct price for a namespaced model, e.g. openai/gpt-4o.
  const host = hostname.toLowerCase();
  const local = host ? candidates.filter(q => q.hostname === host) : [];
  const exact = (list: Quote[]) => list.filter(q => q.modelId.toLowerCase() === id);
  const named = id === shortId ? [] : candidates.filter(q => q.provider === prefix);
  const original = originalProvider(shortId);
  const official = original ? candidates.filter(q => q.provider === original) : [];
  for (const group of [exact(local), local, named, official, exact(candidates), candidates]) {
    if (!group.length) continue;
    if (group.length > 1) return;
    const { provider, modelId, pricing } = group[0];
    return { provider, modelId, pricing };
  }
}

export class ModelPrices {
  private readonly shutdown = new AbortController();
  private pending?: Promise<void>;
  private retryAt = 0;

  constructor(private catalog: PriceCatalog | undefined, private save: (catalog: PriceCatalog) => void) {}

  close() { this.shutdown.abort(); }

  private async refresh() {
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(12_000)]);
    try {
      const response = await fetch("https://models.dev/api.json", { signal, redirect: "error" });
      if (!response.ok) throw new Error("Models.dev HTTP " + response.status);
      const catalog = parseCatalog(await response.json());
      signal.throwIfAborted();
      this.save(catalog);
      this.catalog = catalog;
    } catch {
      // Never replace a working snapshot on network, format or persistence failure.
      this.retryAt = Date.now() + 60_000;
    } finally {
      this.pending = undefined;
    }
  }

  lookupCached(modelId: string, hostname: string) {
    if (!this.catalog || !modelId.trim()) return undefined;
    return matchPrice(this.catalog.quotes, modelId, hostname)?.pricing;
  }

  async lookup(modelId: string, hostname: string): Promise<ModelPriceLookup> {
    const now = Date.now();
    const expired = !this.catalog || now - this.catalog.fetchedAt >= catalogLifetimeMs;
    if (expired && now >= this.retryAt && !this.shutdown.signal.aborted) {
      this.pending ??= this.refresh();
      await this.pending;
    }
    if (!this.catalog || this.shutdown.signal.aborted) return { stale: true };
    const { quotes, fetchedAt } = this.catalog;
    return { match: matchPrice(quotes, modelId, hostname), fetchedAt, stale: Date.now() - fetchedAt >= catalogLifetimeMs };
  }
}
