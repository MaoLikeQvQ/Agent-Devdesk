import { deflateRawSync, inflateRawSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { RequestLogEntry, RequestLogSnapshot, RequestLogSummary } from "@agent-devdesk/contracts";
import { protectModelPayload } from "./credentials.js";

export type RequestLogScope = { projectId?: string; sessionId: string };
type Result = { status?: number; response: string; failed: boolean; truncated: boolean; cancelled?: boolean };
const histories = ["input", "messages", "contents"];

function previewText(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (Array.isArray(value)) {
    for (let i = value.length - 1; i >= 0; i--) {
      const text = previewText(value[i]);
      if (text) return text;
    }
  } else if (value && typeof value === "object") {
    const item = value as Record<string, unknown>;
    for (const key of ["output", "content", "parts", "text", "tool_calls", "function", "name", "type"]) {
      const text = previewText(item[key]);
      if (text) return text;
    }
  }
}

function requestPreview(text: string, apiKey?: string) {
  let preview = text;
  try {
    const body = JSON.parse(text);
    preview = previewText(body?.input ?? body?.messages ?? body?.contents) ?? text;
    // Main injects workspace context before the actual user message.
    const marker = "\n当前用户消息\n";
    if ((preview.startsWith("本会话任务进度") || preview.startsWith("历史对话\n")) && preview.includes(marker))
      preview = preview.slice(preview.lastIndexOf(marker) + marker.length);
    // Tool receipts can be JSON inside a content string. Recheck the decoded
    // output before using it in the list, just like the outer request.
    if (preview.startsWith('{"command":')) {
      const receipt = JSON.parse(preview);
      if (typeof receipt.output === "string" && receipt.output.trim())
        preview = displayBody(receipt.output.trim(), apiKey).text;
    }
  } catch { /* Plain text. */ }
  // Copy the preview so a substring does not retain the entire request.
  return Buffer.from(preview.slice(0, 100)).toString();
}

function displayBody(body: string, apiKey?: string) {
  try { return filterBody(body, apiKey); }
  catch { return { text: "[已隐藏]", filtered: true, truncated: true }; }
}

function filterBody(body: string, apiKey?: string) {
  // Recheck decoded strings. Never retain attachment bytes or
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
  return { text, filtered: text !== normalized, truncated: false };
}

type RecordBody = {
  summary: RequestLogSummary; request: Buffer[]; response?: Buffer; scope?: RequestLogScope; previousId?: string;
};

// Reuse unchanged blocks of long histories without a chain of references
// to prior entries. Evicting the oldest request never breaks the next one.
function packRequest(text: string, previous?: Buffer[]) {
  const bytes = Buffer.from(text);
  const blocks: Buffer[] = [];
  const blockSize = 64 * 1024;
  for (let start = 0; start < bytes.length; start += blockSize) {
    const block = deflateRawSync(bytes.subarray(start, start + blockSize), { level: 1 });
    const prior = previous?.[blocks.length];
    blocks.push(prior?.equals(block) ? prior : block);
  }
  return blocks;
}

function unpackRequest(blocks: Buffer[]) {
  return Buffer.concat(blocks.map(block => inflateRawSync(block))).toString();
}

// Anthropic moves an ephemeral marker from the last user content block to
// the new end of the history. Ignore only that move, never a tool input field.
function movedCacheMarker(prior: unknown, current: unknown, last: unknown) {
  function userBlocks(message: unknown) {
    const row = message as { role?: unknown; content?: unknown };
    if (row?.role === "user" && Array.isArray(row.content)) return row.content;
  }
  const blocks = userBlocks(prior);
  const marker = blocks?.at(-1)?.cache_control;
  if (!blocks || marker?.type !== "ephemeral" ||
      !isDeepStrictEqual(marker, userBlocks(last)?.at(-1)?.cache_control)) return false;
  const tail = { ...blocks.at(-1) };
  delete tail.cache_control;
  return isDeepStrictEqual({ ...prior as object, content: [...blocks.slice(0, -1), tail] }, current);
}

// Only compare sanitized copies, on demand. A rewritten or compacted history
// is not an append, and a removed parameter cannot be represented as an addition.
function compareRequest(request: string, previous: RecordBody): RequestLogEntry["comparison"] {
  let before: Record<string, unknown>, current: Record<string, unknown>;
  try {
    before = JSON.parse(unpackRequest(previous.request));
    current = JSON.parse(request);
  } catch { return; }
  const field = histories.find(name => Array.isArray(current?.[name]));
  if (!field) return;
  const prefix = before?.[field], history = current[field];
  if (!Array.isArray(prefix) || !Array.isArray(history) || !prefix.length || prefix.length > history.length) return;
  const appended = history.length > prefix.length;
  if (!prefix.every((entry, i) => isDeepStrictEqual(entry, history[i]) ||
      (field === "messages" && appended && i === prefix.length - 1 && movedCacheMarker(entry, history[i], history.at(-1))))) return;
  if (Object.keys(before).some(key => !Object.hasOwn(current, key))) return;
  const changes = Object.fromEntries(Object.entries(current).filter(([key, value]) =>
    key !== field && !isDeepStrictEqual(value, before[key])));
  if (appended) changes[field] = history.slice(prefix.length);
  return { previousId: previous.summary.id, previousAt: previous.summary.createdAt,
    skipped: prefix.length, request: JSON.stringify(changes) };
}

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
    const request = unpackRequest(item.request);
    const previous = item.previousId && this.entries.find(entry => entry.summary.id === item.previousId);
    return {
      ...summary, request, comparison: previous ? compareRequest(request, previous) : undefined,
      response: item.response && inflateRawSync(item.response).toString(),
    };
  }

  start({ model, body, apiKey, scope }: { model: string; body: string; apiKey?: string; scope?: RequestLogScope }) {
    if (!this.enabled) return;
    const request = displayBody(body, apiKey);
    const summary: RequestLogSummary = {
      id: randomUUID(), createdAt: new Date().toISOString(), model: displayBody(model, apiKey).text.slice(0, 200),
      status: "pending", preview: requestPreview(request.text, apiKey), requestFiltered: request.filtered,
      requestTruncated: request.truncated, responseTruncated: false,
    };
    const previous = scope && this.entries.find(entry => entry.scope?.sessionId === scope.sessionId &&
      entry.scope.projectId === scope.projectId && entry.summary.model === summary.model);
    const item: RecordBody = { summary, scope, previousId: previous?.summary.id, request: packRequest(request.text, previous?.request) };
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
