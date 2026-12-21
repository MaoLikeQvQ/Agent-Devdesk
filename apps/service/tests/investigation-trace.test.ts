import { expect, it } from "vitest";
import { isCollaborationTool } from "@agent-devdesk/contracts/engine/trace.js";
import { ActivityRecorder } from "../src/activity-trace.js";
import { InvestigationGroup } from "../src/engine/investigation.js";

const recorder = new ActivityRecorder("/workspace", "private-model-key");
function start(toolName: string, args: Record<string, unknown>, hidden = false) {
  return recorder.start({ type: "tool_execution_start", toolCallId: toolName, toolName, args }, hidden);
}
function end(toolName: string, text: string, isError = false) {
  return recorder.end({ type: "tool_execution_end", toolCallId: toolName, toolName, isError, result: { content: [{ type: "text", text }] } });
}

it("projects only an intentional public short name for an investigation", () => {
  const name = "退款金额换算";
  const initial = start("spawn_agent", { name, goal: "PRIVATE" });
  const done = end("spawn_agent", "PRIVATE");
  expect(initial.investigationName).toEqual(name);
  expect(done?.investigationName).toEqual(name);
  expect(JSON.stringify([initial, done])).not.toContain("PRIVATE");
  for (const label of ["private-model-key", "检查密码", "API_KEY", "sk-4567890123456", "file/secret.ts",
    "12345678901", "echo\nname", "email@example.test", "x".repeat(33), "PRIVATE"]) {
    expect(start("spawn_agent", { name: label, goal: "PRIVATE" }).investigationName).toBeUndefined();
  }
  expect(start("spawn_agent", { name }, true).investigationName).toBeUndefined();
});

it("summarizes real list and wait responses by status and tokens without child output or unrelated usage", async () => {
  const group = new InvestigationGroup(async ({ name, reportTokens }) => {
    reportTokens(7);
    if (name === "B") throw new Error("PRIVATE");
    return "PRIVATE";
  });
  const tools = group.tools();
  const call = async (name: string, args: unknown) => {
    const result = await tools.find(t => t.name === name)!.execute("call", args, undefined, undefined, {} as never);
    const content = result.content[0]!;
    if (content.type !== "text") throw new Error("Expected JSON");
    return content.text;
  };
  try {
    const { id } = JSON.parse(await call("spawn_agent", { name: "A", goal: "PRIVATE" }));
    await call("spawn_agent", { name: "B", goal: "PRIVATE" });
    start("list_agents", {});
    const batch = end("list_agents", await call("list_agents", {}));
    expect(batch?.investigations).toEqual({ running: 0, completed: 1, failed: 1, cancelled: 0, tokens: 14 });
    start("wait_agent", { id });
    const one = end("wait_agent", await call("wait_agent", { id }));
    expect(one?.investigations).toEqual({ running: 0, completed: 1, failed: 0, cancelled: 0, tokens: 7 });
    expect(JSON.stringify([batch, one])).not.toMatch(/PRIVATE|investigation-[a-f0-9]/);
  } finally {
    await group.close();
  }
});

it("omits untrusted summaries, arguments and message text from collaboration traces", () => {
  for (const row of ["bad", '{"agents":[{"status":"tokens","tokens":1}]}', '{"agents":[{"status":"running","tokens":-1}]}']) {
    start("wait_agent", {});
    expect(end("wait_agent", row)?.investigations).toBeUndefined();
  }
  start("list_agents", {});
  expect(end("list_agents", '{"agents":[]}', true)?.investigations).toBeUndefined();
  for (const name of ["spawn_agent", "wait_agent", "list_agents", "cancel_agent", "send_agent_message",
    "publish_finding", "read_shared_context", "resolve_finding"]) {
    expect(isCollaborationTool(name)).toBe(true);
    const trace = start(name, { message: "PRIVATE", content: "PRIVATE", id: "PRIVATE", path: "PRIVATE", command: "PRIVATE" });
    expect(JSON.stringify([trace, end(name, "PRIVATE")])).not.toContain("PRIVATE");
  }
});
