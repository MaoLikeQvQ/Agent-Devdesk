import { describe, expect, it } from "vitest";
import { ActivityRecorder } from "../src/activity-trace.js";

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
