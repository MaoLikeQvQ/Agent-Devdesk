import { describe, expect, it } from "vitest";
import { ActivityRecorder } from "../src/activity-trace.js";
import { toolAction } from "../src/engine/activity.js";

function fixture() {
  const recorder = new ActivityRecorder("/workspace", "private-model-key", [{ name: "ui", filePath: "/skills/ui/SKILL.md" }]);
  function start(toolName: string, args: Record<string, unknown>, id = toolName) {
    return recorder.start({ type: "tool_execution_start", toolCallId: id, toolName, args });
  }
  function end(toolName: string, text: string, isError = false, id = toolName) {
    return recorder.end({ type: "tool_execution_end", toolCallId: id, toolName, isError, result: { content: [{ type: "text", text }] } });
  }
  return { recorder, start, end };
}

describe("projected public activity", () => {
  it("reuses file and command traces without exposing session patch content or shell bodies", () => {
    const { start } = fixture();
    const edit = start("session_edit", { path: "view.ts", oldText: "PRIVATE", newText: "PRIVATE" });
    const create = start("session_create", { path: "new.ts", content: "PRIVATE" });
    expect(edit).toMatchObject({ name: "edit", path: "view.ts" });
    expect(create).toMatchObject({ name: "write", path: "new.ts" });
    expect(start("session_check", { command: "git diff --check" })).toMatchObject({ name: "run_check", command: "git diff --check" });
    const custom = start("session_check", { command: "pnpm test && echo PRIVATE" });
    expect(JSON.stringify([edit, create, custom])).not.toContain("PRIVATE");
  });

  it("projects only known browser actions, including when the call fails", () => {
    const { start, end } = fixture();
    const args = { action: "fill", selector: "#PRIVATE", text: "PRIVATE", url: "https://mock.example/?q=PRIVATE" };
    const first = start("browser", args);
    const failed = end("browser", "PRIVATE", true);
    expect(first).toMatchObject({ browserAction: "fill", status: "running" });
    expect(failed).toMatchObject({ id: first.id, browserAction: "fill", status: "failed" });
    expect(toolAction("browser", args)).toBe("浏览器 · 填写表单");
    for (const action of ["PRIVATE", "constructor", ["open"]]) {
      expect(start("browser", { action }).browserAction).toBeUndefined();
      expect(toolAction("browser", { action })).toBe("操作浏览器");
    }
    expect(JSON.stringify([first, failed])).not.toContain("PRIVATE");
  });

  it("records a paused action as a handoff without exposing the verification page", () => {
    const { recorder, start } = fixture();
    start("browser", { action: "screenshot" });
    const paused = recorder.end({ type: "tool_execution_end", toolCallId: "browser", toolName: "browser", isError: false,
      result: { content: [{ type: "text", text: "PRIVATE" }], details: { requiresHuman: true } } });
    expect(paused?.browserAction).toBe("handoff");
    expect(JSON.stringify(paused)).not.toContain("PRIVATE");
  });

  it("pairs concurrent calls by ID without copying tool output", () => {
    const { start, end } = fixture();
    const grep = start("grep", { path: "/workspace/src", pattern: "render", glob: "**/*.tsx" }, "first");
    const read = start("read", { path: "src/index.ts", offset: 7, limit: 10 }, "second");
    expect(read).toMatchObject({ path: "src/index.ts", offset: 7, limit: 10 });
    expect(end("read", "PRIVATE", true, "second")).toMatchObject({ id: read.id, status: "failed" });
    const done = end("grep", "ui.tsx:4: PRIVATE\nui.tsx:8: PRIVATE", false, "first");
    expect(done).toMatchObject({ id: grep.id, status: "completed", path: "src", pattern: "render", glob: "**/*.tsx", count: 2, elapsedMs: expect.any(Number) });
    expect(grep.status).toBe("running");
    expect(JSON.stringify(done)).not.toMatch(/PRIVATE|workspace|first/);
  });

  it("admits only supported arguments and safe command previews", () => {
    const { start, end } = fixture();
    expect(start("bash", { command: "pnpm test" }).command).toBe("pnpm test");
    expect(start("session_check", { command: "pnpm test --user name:private" }).command).toBeUndefined();
    for (const command of ["SECRET_ARGUMENT", "git status && env", "curl -H 'Authorization: Bearer abc'", "pnpm test --key private-model-key", "cat ~/.ssh/id_rsa", "git config --global user.password test"]) {
      expect(start("bash", { command }).command).toBeUndefined();
    }
    expect(start("read", { path: "../private/file" }).path).toBeUndefined();
    expect(start("read", { path: "/skills/ui/SKILL.md" })).toMatchObject({ skill: "ui" });
    expect(start("grep", { pattern: "private-model-key" }).pattern).toBeUndefined();
    const memory = start("search_memory", { q: "private", title: "private" });
    const done = end("search_memory", '[{"title":"private"}]');
    expect(done?.count).toBe(1);
    expect(JSON.stringify([memory, done, start("write", { path: "file", content: "private" })])).not.toContain("private");
  });

  it("publishes only measured and estimated compaction fields", () => {
    const { recorder } = fixture();
    const start = recorder.compact({ type: "compaction_start", reason: "threshold" });
    const done = recorder.compact({
      type: "compaction_end", reason: "threshold", aborted: false, willRetry: false,
      result: { summary: "private", firstKeptEntryId: "private", tokensBefore: 8342, estimatedTokensAfter: 643 },
    });
    expect(done).toMatchObject({ id: start.id, status: "completed", tokensBefore: 8342, estimatedTokensAfter: 643 });
    const failed = recorder.compact({ type: "compaction_end", reason: "overflow", aborted: false, willRetry: false, result: undefined, errorMessage: "private" });
    expect(failed.status).toBe("failed");
    expect(JSON.stringify([done, failed])).not.toContain("private");
  });
});
