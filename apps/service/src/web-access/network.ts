import dns from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import ipaddr from "ipaddr.js";
import { Pool, fetch as undiciFetch } from "undici";
import { AppError } from "../domain/domain.js";

type Address = { address: string; family: 4 | 6 };
const globalV6 = ipaddr.IPv6.parse("2000::");
const unavailable = () => new AppError(403, "WEB_NOT_PUBLIC", "仅允许访问公网 HTTP 或 HTTPS 地址");
const invalidHost = /(?:^|\.)(?:localhost|localdomain|local|lan|home|corp|internal|intranet|onion|arpa|invalid|example|test)$/i;

function publicAddress(address: string): Address {
  const family = isIP(address);
  // Restrict IPv6 to global unicast, excluding mapped, translated and special-use addresses.
  if (family !== 4 && family !== 6) throw unavailable();
  const ip = ipaddr.parse(address);
  if (ip.range() !== "unicast" || (family === 6 && !ip.match(globalV6, 3)) ||
      address === "168.63.129.16") throw unavailable();
  return { address, family };
}

function hostname(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

/** Syntax and literal-address checks only. For a connection, use fetchPublic with a pinned lookup. */
export function parsePublicUrl(raw: string) {
  if (raw.length > 8192 || !/^https?:\/\//i.test(raw) || /[\u0000-\u0020\u007f\\]/.test(raw)) throw unavailable();
  let url: URL;
  try { url = new URL(raw); } catch { throw unavailable(); }
  if (url.username || url.password || !url.hostname) throw unavailable();
  const host = hostname(url);
  if (isIP(host)) publicAddress(host);
  else if (!host.includes(".") || invalidHost.test(host) || host.length > 253 ||
           !host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
    throw unavailable();
  }
  return url;
}

/** Fail the whole name if any answer targets a non-public interface. */
export async function resolvePublicUrl(raw: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const url = parsePublicUrl(raw);
  const host = hostname(url);
  if (isIP(host)) return { url, addresses: [publicAddress(host)] };
  const timeout = AbortSignal.timeout(8_000);
  const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const records = await new Promise<LookupAddress[]>((resolve, reject) => {
    const cancel = () => reject(abort.reason);
    abort.addEventListener("abort", cancel, { once: true });
    dns.lookup(host, { all: true, verbatim: true })
      .then(resolve, reject)
      .finally(() => abort.removeEventListener("abort", cancel));
  }).catch(() => {
    signal?.throwIfAborted();
    throw new AppError(502, "WEB_DNS", "无法解析公网地址，请检查域名和网络连接");
  });
  if (!records.length) throw unavailable();
  return { url, addresses: records.map(({ address }) => publicAddress(address)) };
}

export function pinnedLookup(url: URL, addresses: Address[]): LookupFunction {
  return (name, options, callback) => {
    if (name !== url.hostname) return callback(unavailable(), []);
    const records = options.family ? addresses.filter(item => item.family === options.family) : addresses;
    if (!records.length) return callback(unavailable(), []);
    if (options.all) return callback(null, records);
    callback(null, records[0]!.address, records[0]!.family);
  };
}

/** Never forward a credential to a redirect target. Callers that need redirects validate each new URL. */
export async function fetchPublic(request: Request, policy: AbortSignal) {
  const signal = AbortSignal.any([request.signal, policy]);
  const { url, addresses } = await resolvePublicUrl(request.url, signal);
  signal.throwIfAborted();
  const pool = new Pool(url.origin, {
    connections: 1, allowH2: false, headersTimeout: 30_000, connectTimeout: 10_000,
    connect: { autoSelectFamily: true, lookup: pinnedLookup(url, addresses) },
  });
  try {
    const headers = new Headers(request.headers);
    headers.delete("host");
    // Keep fetch and Pool on the same Undici release. Node 24 embeds an older dispatcher protocol.
    return await undiciFetch(url.href, {
      signal, method: request.method, headers: Object.fromEntries(headers), dispatcher: pool,
      body: request.body, duplex: "half", redirect: request.redirect === "manual" ? "manual" : "error",
    }) as unknown as Response;
  } finally {
    // close() waits for an open response stream. Do not block the caller from consuming it.
    void pool.close().catch(() => pool.destroy());
  }
}
