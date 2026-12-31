import { describe, expect, it, onTestFinished } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateMainTrace, type SessionTrace } from "@agent-devdesk/contracts/engine/trace.js";
import { ActivityRecorder } from "../src/activity-trace.js";
import { toolAction } from "../src/engine/activity.js";

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "trace-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace");
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src/index.ts"), "PRIVATE");
  const recorder = new ActivityRecorder(cwd, "private-model-key", [{ name: "ui", filePath: "/skills/ui/SKILL.md" }]);
  function start(toolName: string, args: Record<string, unknown>, id = toolName) {
    return recorder.start({ type: "tool_execution_start", toolCallId: id, toolName, args });
  }
  function end(toolName: string, text: string, isError = false, id = toolName) {
    return recorder.end({ type: "tool_execution_end", toolCallId: id, toolName, isError, result: { content: [{ type: "text", text }] } });
  }
  return { recorder, start, end, cwd };
}

describe("projected public activity", () => {
  it("links only completed media tools to their output without publishing the tool result", () => {
    const { recorder, start } = fixture();
    const id = "de4e63e8-2773-4227-8715-b9c5af1189db";
    const asset = { id, source: "result", name: "PRIVATE" };
    const success = { status: "succeeded", asset, model: "PRIVATE" };
    function run(toolName: string, details: unknown, isError = false, cancelled = false) {
      start(toolName, { prompt: "PRIVATE" });
      return recorder.end({ type: "tool_execution_end", toolCallId: toolName, toolName, isError,
        result: { details, content: [{ type: "text", text: JSON.stringify(success) }] } }, cancelled);
    }
    for (const name of ["generate_image", "edit_image", "generate_gif"]) {
      const trace = run(name, success);
      expect(trace).toMatchObject({ status: "completed", mediaAssetId: id });
      expect(JSON.stringify(trace)).not.toContain("PRIVATE");
    }
    expect(run("media_catalog", success)?.mediaAssetId).toBeUndefined();
    expect(run("generate_image", success, true)?.mediaAssetId).toBeUndefined();
    expect(run("generate_image", success, false, true)?.mediaAssetId).toBeUndefined();
    for (const details of [undefined, { status: "failed", asset }, { ...success, asset: { id, source: "upload" } },
      { ...success, asset: { ...asset, id: "PRIVATE" } }]) {
      expect(run("generate_image", details)?.mediaAssetId).toBeUndefined();
    }
  });

  it("keeps multiple inline results in order beyond the latest 100 ordinary activities", () => {
    const recent = Array.from({ length: 120 }, (_, i): SessionTrace =>
      ({ id: String(i), kind: "tool", name: "read", status: "completed" }));
    const results = ["first", "second"].map((id): SessionTrace =>
      ({ id, kind: "tool", name: "generate_image", status: "completed", mediaAssetId: id }));
    expect(recent.reduce(updateMainTrace, [] as SessionTrace[])).toEqual(recent.slice(-100));
    expect(recent.reduce(updateMainTrace, results)).toEqual([...results, ...recent.slice(-100)]);
  });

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
    const { start, end, cwd } = fixture();
    const grep = start("grep", { path: join(cwd, "src"), pattern: "render", glob: "**/*.tsx" }, "first");
    const read = start("read", { path: "src/index.ts", offset: 7, limit: 10 }, "second");
    expect(read).toMatchObject({ path: "src/index.ts", offset: 7, limit: 10 });
    expect(end("read", "PRIVATE", true, "second")).toMatchObject({ id: read.id, status: "failed" });
    const done = end("grep", "ui.tsx:4: PRIVATE\nui.tsx:8: PRIVATE", false, "first");
    expect(done).toMatchObject({ id: grep.id, status: "completed", path: "src", pattern: "render", glob: "**/*.tsx", count: 2, elapsedMs: expect.any(Number) });
    expect(grep.status).toBe("running");
    expect(JSON.stringify(done)).not.toMatch(/PRIVATE|workspace|first/);
  });

  it("records actual defaults and redacts independently without leaking through a link or a query", () => {
    const { start, end, cwd } = fixture();
    const external = join(cwd, "../private.txt");
    writeFileSync(external, "private");
    symlinkSync(external, join(cwd, "alias"));
    expect(start("ls", {})).toMatchObject({ scope: "default", path: "." });
    expect(start("ls", { path: "." })).toMatchObject({ scope: "explicit", path: "." });
    expect(start("find", { pattern: "src/**/*.ts" })).toMatchObject({ scope: "default", path: ".", pattern: "src/**/*.ts" });
    const long = "render.*".repeat(45);
    expect(start("grep", { pattern: long }).pattern).toBe(long);
    const hidden = start("grep", { path: "alias", pattern: "render", glob: "*.ts" });
    expect(hidden).toMatchObject({ scope: "explicit", hiddenFields: ["path"], pattern: "render", glob: "*.ts" });
    expect(JSON.stringify([hidden, start("read", { path: "alias" }), end("read", "private")])).not.toMatch(/alias|private/);
    for (const pattern of ["key=/another/system/path", "target=\\/Users\\/private", "C:\\Users\\private", "sk_example-long-key",
      "access_token=private", "private-model-key", "x".repeat(1025)]) {
      const call = start("grep", { pattern, path: "src", glob: "*.ts" });
      expect(call).toMatchObject({ hiddenFields: ["pattern"], path: "src", glob: "*.ts" });
      expect(call.pattern).toBeUndefined();
    }
    const unknown = start("custom_private_plugin", { path: "src", pattern: "private" });
    expect(unknown.name).toBe("other");
    expect(JSON.stringify(unknown)).not.toMatch(/private|src/);
    for (const name of ["delegate_workspace_worker", "codemode", "web_search", "generate_image"]) {
      expect(start(name, { query: "private" }).name).toBe(name);
    }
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
