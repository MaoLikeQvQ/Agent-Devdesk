import type { RequestLogs, RequestLogScope } from "./request-logs.js";

// Reassemble visible deltas before log redaction. Credentials may straddle
// both network chunks and provider events. Never expose raw SSE metadata.
class ResponseCapture {
  private readonly decoder = new TextDecoder();
  private partial: string[] = [];
  text = "";
  truncated = false;
  complete = false;
  failed = false;

  constructor(private readonly streaming: boolean) {}

  private append(value: unknown) {
    if (typeof value !== "string") return;
    this.text += value;
  }

  private event(line: string) {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data === "[DONE]") {
      this.complete = true;
      return;
    }
    try {
      const value = JSON.parse(data);
      if (value?.error || value?.type === "response.failed" || value?.type === "response.incomplete") {
        this.failed = true;
        this.append(value.error?.message ?? value.response?.error?.message);
      } else if (value?.type === "message_stop" || value?.type === "response.completed") {
        this.complete = true;
      } else if (value?.type === "content_block_start") {
        this.append(value.content_block?.name ?? value.content_block?.text);
      } else if (value?.type === "content_block_delta") {
        this.append(value.delta?.text ?? value.delta?.partial_json);
      } else if (value?.type === "response.output_item.added") {
        this.append(value.item?.name);
      } else if (value?.type === "response.output_text.delta" || value?.type === "response.function_call_arguments.delta") {
        this.append(value.delta);
      } else if (Array.isArray(value?.choices)) {
        for (const choice of value.choices) {
          this.append(choice?.delta?.content);
          for (const call of choice?.delta?.tool_calls ?? []) {
            this.append(call?.function?.name);
            this.append(call?.function?.arguments);
          }
        }
      }
    } catch { this.truncated = true; }
  }

  read(chunk?: Uint8Array) {
    const text = this.decoder.decode(chunk, { stream: !!chunk });
    if (!this.streaming) return this.append(text);
    // A single JSON event may span many chunks. Join it only at a line boundary.
    const lines = text.split("\n");
    const tail = chunk ? lines.pop() : undefined;
    if (lines.length && this.partial.length) {
      lines[0] = this.partial.join("") + lines[0];
      this.partial = [];
    }
    if (tail) this.partial.push(tail);
    for (const line of lines) this.event(line);
    if (!chunk && !this.complete) this.failed = true;
  }
}

export function requestLogFetch(logs: RequestLogs | undefined, model: string, apiKey?: string, send: typeof fetch = fetch,
  scope?: RequestLogScope): typeof fetch {
  if (!logs) return send;
  return async (input, init) => {
    if (!logs.enabled) return send(input, init);
    const request = input instanceof Request ? input : undefined;
    let body: string;
    try {
      if (typeof init?.body === "string") body = init.body;
      else if (init?.body instanceof ArrayBuffer || ArrayBuffer.isView(init?.body)) body = new TextDecoder().decode(init.body);
      else if (request?.body && !init?.body) body = await request.clone().text();
      else return send(input, init);
    } catch { return send(input, init); }
    const signal = init?.signal ?? request?.signal;
    return logModelRequest(logs, model, apiKey, body, signal, () => send(input, init), scope);
  };
}

// Read only when the SDK pulls. A second Response.clone() consumer would keep
// pulling on cancellation and could buffer an unbounded stream for the SDK.
export async function logModelRequest(
  logs: RequestLogs | undefined, model: string, apiKey: string | undefined, body: string,
  signal: AbortSignal | undefined, send: () => Promise<Response>, scope?: RequestLogScope,
): Promise<Response> {
  const finish = logs?.start({ model, apiKey, body, scope });
  if (!finish) return send();
  let response: Response;
  try {
    response = await send();
  } catch (error) {
    finish({ failed: true, cancelled: signal?.aborted, response: "", truncated: false });
    throw error;
  }
  const { status, statusText, headers } = response;
  const streaming = !!headers.get("content-type")?.includes("text/event-stream");
  const capture = new ResponseCapture(streaming);
  let settled = false;
  const settle = (failed = false, cancelled = false) => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener("abort", abort);
    const interrupted = cancelled && response.ok && !capture.complete && !capture.failed;
    capture.read();
    finish({ status, response: capture.text, truncated: capture.truncated,
      failed: failed || capture.failed || !response.ok,
      cancelled: interrupted && !capture.complete });
  };
  function abort() { settle(true, true); }
  if (!response.body) {
    settle();
    return response;
  }
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const reader = response.body.getReader();
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          settle();
          controller.close();
        } else {
          if (!settled) capture.read(next.value);
          controller.enqueue(next.value);
        }
      } catch (error) {
        settle(true);
        controller.error(error);
      }
    },
    cancel(reason) {
      settle(false, true);
      return reader.cancel(reason);
    },
  }), { status, statusText, headers });
}
