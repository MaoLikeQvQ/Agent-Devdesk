import { deflateRawSync, inflateRawSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import type { RequestLogEntry, RequestLogSnapshot, RequestLogSummary } from "@agent-devdesk/contracts";
import { protectModelPayload } from "./credentials.js";

const limit = 256 * 1024;
type Result = { status?: number; response: string; failed: boolean; truncated: boolean; cancelled?: boolean };

function requestPreview(text: string) {
  let preview = text;
  try {
    const body = JSON.parse(text);
    const messages = body?.messages ?? body?.input;
    if (Array.isArray(messages)) {
      const content = messages.findLast(item => item?.role === "user")?.content;
      const value = Array.isArray(content) ? content.find(part => typeof part?.text === "string")?.text : content;
      if (typeof value === "string") preview = value;
    }
  } catch { /* Text or a clipped request: show its prefix. */ }
  // Copy the preview so a substring does not retain the entire request.
  return Buffer.from(preview.slice(0, 100)).toString();
}

function displayBody(body: string, apiKey?: string) {
  try { return filterBody(body, apiKey); }
  catch { return { text: "[已隐藏]", filtered: true, truncated: true }; }
}

function filterBody(body: string, apiKey?: string) {
  // Recheck decoded strings before clipping. Never retain attachment bytes or
  // provider signatures, even when the outbound protocol requires them.
  let parsed: unknown;
  try { parsed = JSON.parse(body); }
  catch { parsed = body; }
  const safe = protectModelPayload({ input: parsed }, apiKey).input;
  const plain = typeof parsed === "string" && parsed === body;
  const normalized = plain ? body : JSON.stringify(parsed);
  const display = plain ? String(safe) : JSON.stringify(safe, (field, value) => {
    if (["signature", "encrypted_content", "thinking_signature"].includes(field)) return "[已隐藏]";
    if (typeof value === "string" && (/^data:.*;base64,/i.test(value) ||
        (field === "data" && /^[\w+/=]+$/.test(value)))) return "[已隐藏]";
    return value;
  });
  const text = apiKey ? display.replaceAll(apiKey, "[已隐藏]") : display;
  return { text: text.slice(0, limit), filtered: text !== normalized, truncated: text.length > limit };
}

type RecordBody = { summary: RequestLogSummary; request: Buffer; response?: Buffer };

export class RequestLogs {
  private entries: RecordBody[] = [];
  constructor(public enabled = false) {}

  configure(enabled: boolean) {
    this.enabled = enabled;
    if (!enabled) this.entries = [];
  }

  snapshot(summary = false): RequestLogSnapshot {
    return { enabled: this.enabled, entries: summary ? [] : this.entries.map(item => item.summary) };
  }

  detail(id: string): RequestLogEntry | undefined {
    const item = this.entries.find(entry => entry.summary.id === id);
    if (!item) return;
    const { preview, ...summary } = item.summary;
    return {
      ...summary, request: inflateRawSync(item.request).toString(),
      response: item.response && inflateRawSync(item.response).toString(),
    };
  }

  start({ model, body, apiKey }: { model: string; body: string; apiKey?: string }) {
    if (!this.enabled) return;
    const request = displayBody(body, apiKey);
    const summary: RequestLogSummary = {
      id: randomUUID(), createdAt: new Date().toISOString(), model: displayBody(model, apiKey).text.slice(0, 200),
      status: "pending", preview: requestPreview(request.text), requestFiltered: request.filtered,
      requestTruncated: request.truncated, responseTruncated: false,
    };
    // Conversation history repeats across requests. Keep compressed copies
    // only in this service instance, and inflate just the selected entry.
    const item: RecordBody = { summary, request: deflateRawSync(request.text, { level: 1 }) };
    this.entries.unshift(item);
    if (this.entries.length > 1000) this.entries.pop();
    return (result: Result) => {
      if (!this.entries.includes(item)) return;
      summary.status = result.cancelled ? "cancelled" : result.failed ? "failed" : "completed";
      summary.httpStatus = result.status;
      const response = displayBody(result.response, apiKey);
      item.response = deflateRawSync(response.text, { level: 1 });
      summary.responseTruncated = result.truncated || response.truncated;
    };
  }
}
