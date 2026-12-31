import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { ToolContext } from "../src/agent/tool-context.js";

function pair(id: string, text: string, path = "a.ts", failed = false) {
  return [
    { role: "assistant", content: [{ type: "toolCall", name: "read", id, arguments: { path } }] },
    { role: "toolResult", toolCallId: id, toolName: "read", isError: failed, content: [{ type: "text", text }] },
  ];
}
const event = (...items: unknown[]) => ({ type: "context", messages: items } as ContextEvent);
function result(context: ToolContext, input: ContextEvent, index = 1) {
  const message = context.project(input).messages[index];
  assert.ok(message.role === "toolResult" && message.content[0].type === "text");
  return message.content[0].text;
}

test("omit only identical read ranges and preserve changed results, errors and transcript", () => {
  const output = new ToolContext();
  const text = "hello".repeat(1000);
  const input = event(...pair("first", text), ...pair("second", text));
  const original = JSON.stringify(input);
  assert.match(result(output, input), /相同范围/);
  assert.equal(result(output, input, 3), text);
  assert.equal(JSON.stringify(input), original);
  assert.equal(result(output, event(...pair("a", text), ...pair("b", text + "!"))), text);
  assert.equal(result(output, event(...pair("a", text), ...pair("b", text, "b.ts"))), text);
  assert.equal(result(output, event(...pair("a", text, "a.ts", true), ...pair("b", text))), text);
});

test("page older large text only within the visible context, retaining recent results", async () => {
  const output = new ToolContext();
  const text = "start" + "中".repeat(13000) + "end";
  const input = event(...pair("first", text), ...pair("second", "2"), ...pair("third", text, "b.ts"));
  const preview = result(output, input);
  assert.ok(preview.startsWith("start") && preview.endsWith("end") && preview.length < 3300);
  assert.equal(result(output, input, 5), text);
  const ref = /ref=([a-f0-9]+)/.exec(preview)![1];
  const read = (offset: number) => output.tool.execute("id", { ref, offset }, undefined, undefined, {} as never);
  let full = "";
  while (full.length < text.length) {
    const page = await read(full.length);
    assert.ok(page.content[0].type === "text");
    full += JSON.parse(page.content[0].text).text;
  }
  assert.equal(full, text);
  output.project(event());
  await assert.rejects(read(0), /不可用/);
});
