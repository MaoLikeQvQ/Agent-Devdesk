import { expect, it, vi } from "vitest";
import { requestLogFetch } from "../src/privacy/request-log-fetch.js";
import { RequestLogs } from "../src/privacy/request-logs.js";
import { anthropicTextResponse, anthropicToolResponse } from "./model-http.js";

function latest(logs: RequestLogs) {
  return logs.detail(logs.snapshot().entries[0].id)!;
}

const uri = "https://model.example/v1/completions?private-query";
const input = { method: "POST", body: '{"messages":["[已隐藏]"]}', headers: { Authorization: "private-header" } };
const headers = { "content-type": "text/event-stream" };

it("retains long split SSE records and the complete sanitized body across related fetches", async () => {
  const logs = new RequestLogs(true);
  const text = "长".repeat(270000) + "末尾";
  const raw = 'data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: text }) + '\n\ndata: [DONE]\n\n';
  const bytes = new TextEncoder().encode(raw);
  const send = requestLogFetch(logs, "test", undefined, async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, 800003));
      controller.enqueue(bytes.slice(800003));
      controller.close();
    },
  }), { headers }), { sessionId: "one" });
  const before = [{ role: "user", content: text }];
  await (await send(uri, { ...input, body: JSON.stringify({ messages: before }) })).text();
  const body = JSON.stringify({ messages: [...before, { role: "tool", content: "后续" }] });
  expect((await (await send(uri, { ...input, body })).text()).length).toBe(raw.length);
  const entry = latest(logs);
  expect(entry.responseTruncated).toBe(false);
  expect(entry.response).toBe(text);
  expect(entry.request).toBe(body);
  expect(JSON.parse(entry.comparison!.request)).toEqual({ messages: [{ role: "tool", content: "后续" }] });
});

it("observes the bytes sent on a retry, reassembles visible SSE deltas and preserves every byte for the SDK", async () => {
  const logs = new RequestLogs(true);
  const raw = anthropicTextResponse(["你好", "private-", "value"]);
  const bytes = new TextEncoder().encode(raw);
  const send = requestLogFetch(logs, "test", "private-value", async request => {
    expect(await (request as Request).text()).toBe(input.body);
    return new Response(new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }), { headers });
  });
  const response = await send(new Request(uri, input));
  expect(latest(logs).status).toBe("pending");
  expect(await response.text()).toBe(raw);
  expect(latest(logs)).toMatchObject({
    status: "completed", httpStatus: 200, response: "你好[已隐藏]", request: input.body,
  });
  expect(JSON.stringify(latest(logs))).not.toContain("private-");
});

it.each([
  ['data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', "ok"],
  ['data: {"type":"response.output_text.delta","delta":"text"}\n\ndata: {"type":"response.completed"}\n\n', "text"],
  [anthropicToolResponse("read", { path: "a" }), 'read{"path":"a"}'],
])("collects visible completions, responses and tool calls", async (raw, text) => {
  const logs = new RequestLogs(true);
  const send = requestLogFetch(logs, "test", undefined, async () => new Response(raw, { headers }));
  await (await send(uri, input)).text();
  expect(latest(logs).response).toBe(text);
});

it("propagates SDK cancellation, HTTP and network failures without recording exception messages", async () => {
  const logs = new RequestLogs(true);
  const cancel = vi.fn();
  const send = requestLogFetch(logs, "test", undefined, async () => new Response(new ReadableStream({ cancel })));
  const response = await send(uri, input);
  await response.body!.cancel("stop");
  expect(cancel).toHaveBeenCalledWith("stop");
  expect(latest(logs).status).toBe("cancelled");
  const retry = requestLogFetch(logs, "test", undefined, async () => new Response("later", { status: 503 }));
  await (await retry(uri, input)).body!.cancel();
  expect(latest(logs)).toMatchObject({ status: "failed", httpStatus: 503 });
  const fail = requestLogFetch(logs, "test", undefined, async () => { throw new Error("private-error"); });
  await expect(fail(uri, input)).rejects.toThrow("private-error");
  expect(latest(logs).status).toBe("failed");
  expect(JSON.stringify(latest(logs))).not.toContain("private-error");
});

it("does not fork a request when disabled and does not repopulate a cleared log", async () => {
  const logs = new RequestLogs();
  const send = requestLogFetch(logs, "test", undefined, async () => new Response("ok"));
  const request = new Request(uri, input);
  const clone = vi.spyOn(request, "clone");
  await (await send(request)).text();
  expect(clone).not.toHaveBeenCalled();
  expect(logs.snapshot().entries).toEqual([]);
  logs.configure(true);
  const response = await send(uri, input);
  logs.configure(false);
  logs.configure(true);
  await response.text();
  expect(logs.snapshot().entries).toEqual([]);
});

it("does not report premature stream EOF as a completed response", async () => {
  const logs = new RequestLogs(true);
  const raw = 'data: {"type":"response.output_text.delta","delta":"partial"}\n\n';
  const send = requestLogFetch(logs, "test", undefined, async () => new Response(raw, { headers }));
  expect(await (await send(uri, input)).text()).toBe(raw);
  expect(latest(logs)).toMatchObject({ status: "failed", httpStatus: 200, response: "partial" });
});
