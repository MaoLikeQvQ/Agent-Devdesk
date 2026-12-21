import { credentialKey, scanRules } from "./rules.js";

// Ordinary conversations keep code, names and business values. This narrower
// filter only applies to the transport copy, never to provider authentication.
export function protectModelPayload<T>(payload: T, key?: string): T {
  function visit(value: unknown, field: string, depth: number, schema: boolean): unknown {
    if (depth > 64) throw new Error("请求内容嵌套过深，已阻止发送");
    if (!schema && value != null && credentialKey.test(field)) return "[已隐藏]";
    if (Array.isArray(value)) return value.map(item => visit(item, field, depth + 1, schema));
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, visit(item, name, depth + 1, schema)]));
    }
    if (typeof value !== "string" || !value) return value;
    // Keep opaque identifiers intact. Never exempt an entire text field just
    // because it begins with a URL or contains an image-looking prefix.
    if (["signature", "encrypted_content", "id", "call_id", "tool_call_id"].includes(field) ||
        (/^data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=]+$/i.test(value) && ["url", "image_url"].includes(field)))
      return value;
    const text = key && key.length >= 8 ? value.replaceAll(key, "[已隐藏]") : value;
    // Pasted references should not hide a credential elsewhere in the same message.
    const view = text.replace(/\[\[[A-Z][A-Z0-9_]*_[\w-]+\]\]/g, token => " ".repeat(token.length));
    const hits = scanRules({ source: "model", text: view }).filter(hit => hit.action !== "mask")
      .sort((a, b) => a.start - b.start || b.end - a.end);
    if (!hits.length) return text;
    const parts: string[] = [];
    let cursor = 0;
    for (const hit of hits) {
      if (hit.action === "block") throw new Error("模型请求中包含私钥或无法安全解析的凭据，已阻止发送");
      if (hit.start >= cursor) parts.push(text.slice(cursor, hit.start), "[已隐藏]");
      cursor = Math.max(cursor, hit.end);
    }
    return parts.join("") + text.slice(cursor);
  }
  if (!payload || typeof payload !== "object") return payload;
  const copy = { ...payload } as Record<string, unknown>;
  for (const name of ["messages", "input", "contents", "system", "instructions", "tools"]) {
    if (name in copy) copy[name] = visit(copy[name], name, 0, name === "tools");
  }
  return copy as T;
}
