import { credentialFilter } from "../engine/model-credentials.js";
import { AppError } from "../domain/domain.js";
import { scanRules } from "../privacy/rules.js";
import { parsePublicUrl } from "./network.js";

const localData = /[\u0000-\u001f\u007f]|(?:^|[\s"'=:])(?:\/(?:Users|home|private|root|var|tmp|etc|Volumes)\/|[a-z]:[\\/]|~\/|file:|localhost\b)/i;
const secretValue = /\b(?:tvly-[\w-]+|[a-z0-9]{48,})\b|(?:^|[?&#;\s])(?:access[_-]?token|api[_-]?key|sig(?:nature)?|key|code|session(?:[_-]?id)?|auth|jwt|x-amz-\w+|x-goog-\w+)=/i;
const denied = () => new AppError(403, "WEB_PRIVATE_DATA", "内容可能包含凭据、个人资料或本机信息，请仅提供公开关键词或公开链接");

export function publicText(value: string, keys: string[], isUrl = false) {
  let text = value.normalize("NFKC");
  const credentials = credentialFilter(keys);
  for (let pass = 0; pass < 4; pass++) {
    const decoded = isUrl ? text.replaceAll("+", " ") : text;
    // The caller validates literal addresses separately. IPs embedded in a query remain private.
    const hostEnd = isUrl ? decoded.match(/^https?:\/\/(?:\d+\.){3}\d+(?=[:/?#]|$)/i)?.[0].length : undefined;
    if (localData.test(decoded) || secretValue.test(decoded) || credentials.contains(text) ||
        (decoded !== text && credentials.contains(decoded)) ||
        scanRules({ text: decoded, source: "web" }).some(hit => hit.kind !== "IP_ADDRESS" || hit.end !== hostEnd)) throw denied();
    if (!/%[\da-f]{2}/i.test(text)) return;
    try { text = decodeURIComponent(text); } catch { throw denied(); }
  }
  throw denied();
}

export function publicPage(raw: string, keys: string[]) {
  const url = parsePublicUrl(raw);
  if (url.port) throw new AppError(403, "WEB_PORT", "读取网页只允许使用默认的 HTTP 或 HTTPS 端口");
  publicText(url.href, keys, true);
  return url;
}

// Never send a raw error body, authorization header or provider secret to the model.
export function cleanText(value: string, keys: string[]) {
  const filtered = credentialFilter(keys).redact(value).replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "");
  if (/PRIVATE KEY-----/i.test(filtered)) return "[已隐藏]";
  const hits = scanRules({ source: "response", text: filtered }).sort((a, b) => a.start - b.start);
  let start = 0;
  const parts: string[] = [];
  for (const hit of hits) {
    if (hit.start >= start) parts.push(filtered.slice(start, hit.start), "[已隐藏]");
    start = Math.max(start, hit.end);
  }
  return parts.join("") + filtered.slice(start);
}
