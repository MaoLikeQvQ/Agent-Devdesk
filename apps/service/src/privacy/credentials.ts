import { credentialKey, scanRules } from "./rules.js";

// The scanner flags individual PEM delimiters, not the sensitive bytes between
// them. Only preserve surrounding text for unambiguous, matching pairs.
function hidePrivateKeys(text: string) {
  const markers = scanRules({ source: "model", text }).filter(hit => hit.kind === "PRIVATE_KEY");
  if (markers.length % 2) return null;
  let result = "", cursor = 0;
  for (let i = 0; i < markers.length; i += 2) {
    const begin = markers[i], end = markers[i + 1];
    const opening = text.slice(begin.start, begin.end).toUpperCase();
    const closing = text.slice(end.start, end.end).toUpperCase();
    if (!/^-----\s*BEGIN\s/.test(opening) || opening.replace("BEGIN", "END") !== closing) return null;
    result += text.slice(cursor, begin.start) + "[已隐藏]";
    cursor = end.end;
  }
  return result + text.slice(cursor);
}

// Ordinary conversations keep code, names and business values. This narrower
// filter only applies to the transport copy, never to provider authentication.
export function protectModelPayload<T>(payload: T, key?: string): T {
  function visit(value: unknown, field: string, depth: number, schema: boolean): unknown {
    if (depth > 64) throw new Error("请求内容嵌套过深，已阻止发送");
    if (!schema && value != null && credentialKey.test(field)) return "[已隐藏]";
    if (Array.isArray(value)) {
      // A tool may split one file across text blocks. A bare middle block
      // has no PEM markers of its own and must not survive independently.
      const blocks = ["content", "parts", "output", "system"].includes(field) && value.length > 1;
      const hideGroup = blocks && value.some(item => {
        const text = typeof item === "string" ? item : item?.text;
        return typeof text === "string" && /PRIVATE KEY-----/i.test(text) && hidePrivateKeys(text) === null;
      });
      return value.map(item => {
        if (hideGroup && typeof item === "string") return "[已隐藏]";
        if (hideGroup && typeof item?.text === "string") item = { ...item, text: "[已隐藏]" };
        return visit(item, field, depth + 1, schema);
      });
    }
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, visit(item, name, depth + 1, schema)]));
    }
    if (typeof value !== "string" || !value) return value;
    // Keep opaque identifiers intact. Never exempt an entire text field just
    // because it begins with a URL or contains an image-looking prefix.
    if (["signature", "encrypted_content", "id", "call_id", "tool_call_id"].includes(field) ||
        (/^data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=]+$/i.test(value) && ["url", "image_url"].includes(field)))
      return value;
    const withoutKeys = /PRIVATE KEY-----/i.test(value) ? hidePrivateKeys(value) : value;
    const fallback = field === "arguments" ? '{"redacted":"[已隐藏]"}' : "[已隐藏]";
    if (withoutKeys === null) return fallback;
    const text = key && key.length >= 8 ? withoutKeys.replaceAll(key, "[已隐藏]") : withoutKeys;
    // Pasted references should not hide a credential elsewhere in the same message.
    const view = text.replace(/\[\[[A-Z][A-Z0-9_]*_[\w-]+\]\]/g, token => " ".repeat(token.length));
    const hits = scanRules({ source: "model", text: view }).filter(hit => hit.action !== "mask")
      .sort((a, b) => a.start - b.start || b.end - a.end);
    if (!hits.length) return text;
    const parts: string[] = [];
    let cursor = 0;
    for (const hit of hits) {
      // An ambiguous match may cover only the separator. Discard the
      // entire text field, retaining the tool call ID and other messages.
      if (hit.action === "block") return fallback;
      if (hit.start >= cursor) parts.push(text.slice(cursor, hit.start), "[已隐藏]");
      cursor = Math.max(cursor, hit.end);
    }
    const sanitized = parts.join("") + text.slice(cursor);
    if (field === "arguments") {
      // Shell flags and unquoted assignments can consume the closing JSON
      // delimiters. Never send a malformed tool call on the following turn.
      try { JSON.parse(sanitized); } catch { return fallback; }
    }
    return sanitized;
  }
  if (!payload || typeof payload !== "object") return payload;
  const copy = { ...payload } as Record<string, unknown>;
  for (const name of ["messages", "input", "contents", "system", "instructions", "tools"]) {
    if (name in copy) copy[name] = visit(copy[name], name, 0, name === "tools");
  }
  return copy as T;
}
