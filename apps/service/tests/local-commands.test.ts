import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { ActivityRecorder } from "../src/activity-trace.js";
import { LocalCommands } from "../src/local-commands.js";
import { Runtime } from "../src/engine/runtime.js";
import { Store } from "../src/engine/store.js";
import { loadSettings } from "../src/engine/config.js";
import { tempDir, testConfig } from "./helpers.js";
import { waitFor } from "./fakes.js";
import { buildFixtureServer, attachFixtureRuntime, fixtureApi } from "./project-server.js";

it("keeps live output and timeouts local, including calls with the same SDK id in separate sessions", () => {
  const db = new Database(":memory:");
  const log = new LocalCommands(db);
  const first = new ActivityRecorder("/work", undefined, [], { log, owner: "session-a" });
  const other = new ActivityRecorder("/work", undefined, [], { log, owner: "session-b" });
  const start = { type: "tool_execution_start", toolName: "session_check", toolCallId: "check",
    args: { command: "printf PRIVATE && sleep 1" } } as const;
  const a = first.start(start), b = other.start(start);
  const check = log.check("session-a", "check")!;
  expect(check.traceId).toBe(a.id);
  check.append("PRIVATE line\n");
  check.append("partial");
  expect(log.read("session-b", a.id)).toBeNull();
  expect(log.read("session-b", b.id)?.output).toBe("");
  expect(log.read("session-a", a.id)?.output).toBe("PRIVATE line\npartial");
  const end = { type: "tool_execution_end" as const, toolName: "session_check", toolCallId: "check",
    isError: true, result: { content: [{ type: "text", text: "命令运行超时" }] } };
  const failed = first.end(end);
  expect(failed).toMatchObject({ id: a.id, status: "failed" });
  expect(failed?.exitCode).toBeUndefined();
  expect(log.read("session-a", a.id)).toEqual({
    command: start.args.command, output: "PRIVATE line\npartial", error: "命令运行超时",
  });
  expect(log.check("session-a", "check")).toBeUndefined();
  expect(JSON.stringify([a, b, failed])).not.toMatch(/PRIVATE|partial|超时/);
  const stopped = other.end(end, true);
  expect(stopped?.status).toBe("cancelled");
  expect(log.read("session-b", b.id)?.error).toBeUndefined();
  log.purge("session-a");
  expect(log.read("session-a", a.id)).toBeNull();
  expect(log.read("session-b", b.id)?.command).toBe(start.args.command);
  db.close();
});

it("reports only timing while folded, streams owned chunks and stops through the project session", async () => {
  const config = testConfig(await tempDir(), await tempDir(), 4310);
  await loadSettings(config);
  const store = new Store(":memory:");
  const runtime = new Runtime(config, store);
  const app = await buildFixtureServer(config, store, { logger: false });
  attachFixtureRuntime(app, runtime);
  try {
    const id = store.sessions()[0]!.id;
    const other = store.createSession("other").id;
    const headers = { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310" };
    const path = `${fixtureApi}/sessions/${id}`;
    const command = `node -e "console.log('private-first');setTimeout(()=>console.error('private-last'),400);setTimeout(()=>{},8000)"`;
    const recorder = new ActivityRecorder(config.project, undefined, [], { log: store.localCommands, owner: id });
    await runtime.edits.act(id, { action: "mode", mode: "full" });
    runtime.edits.begin(id, "input");
    const trace = recorder.start({ type: "tool_execution_start", toolName: "session_check", toolCallId: "one", args: { command } });
    const url = path + "/commands/" + trace.id;
    const tool = runtime.edits.tools(id, ["write"]).find(t => t.name === "session_check")!;
    const execute = (call: string, command: string) => tool.execute(call, { command }, undefined, undefined, {} as never);
    const result = execute("one", command).then(() => "completed", () => "cancelled");
    const detail = () => store.localCommands.read(id, trace.id)!;
    expect(detail().progress?.timeoutMs).toBe(1800000);
    expect(detail().progress?.lastOutputAt).toBeUndefined();
    await waitFor(() => detail().output.includes("private-first"), 3000);
    const first = detail().progress!;
    const summary = await app.inject({ url: url + "?view=progress", headers });
    expect(summary.statusCode).toBe(200);
    expect(summary.headers["cache-control"]).toContain("no-store");
    expect(summary.json().progress.startedAt).toBe(first.startedAt);
    expect(summary.body + JSON.stringify(trace)).not.toContain("private-");
    expect((await app.inject({ url: url.replace(id, other) + "?view=progress", headers })).statusCode).toBe(404);
    expect((await app.inject({ url, headers, remoteAddress: "192.0.2.1" })).statusCode).toBe(403);
    await waitFor(() => detail().output.includes("private-last"), 3000);
    const latest = (await app.inject({ url: url + "?view=live", headers })).json();
    expect(latest.output).toBe("private-first\nprivate-last\n");
    expect(latest.progress.lastOutputAt).toBeGreaterThan(first.lastOutputAt!);
    expect((await app.inject({ method: "POST", url: path + "/stop", headers, payload: {} })).statusCode).toBe(202);
    expect(await result).toBe("cancelled");
    recorder.close();
    expect(detail().progress).toBeUndefined();
    expect(detail().output).toBe(latest.output);
    expect(detail().error).toContain("停止");
    expect(detail().exitCode).toBeUndefined();
    expect((await app.inject({ url: url + "?view=progress", headers })).json()).toEqual({ output: "" });
    runtime.edits.begin(id, "next");
    await execute("two", "node --version");
    runtime.edits.finish(id, "completed");
    expect(runtime.edits.state(id).runs.map(r => r.status)).toEqual(["stopped", "completed"]);
  } finally {
    await runtime.close();
    await app.close();
    store.close();
  }
}, 15000);

it("bounds long output and retires old records without deleting other sessions' recent commands", () => {
  const db = new Database(":memory:");
  const log = new LocalCommands(db);
  const running = log.start("first", "large", "session_check", "call", "pnpm test");
  const check = log.check("first", "call")!;
  check.append("begin" + "x".repeat(1024 * 1024));
  check.append("end");
  const live = log.read("first", "large", "live")!;
  expect(live.output).toHaveLength(32768);
  expect(live.output.endsWith("end")).toBe(true);
  expect(live.truncated).toBe(true);
  running.finish();
  check.append("late");
  const saved = log.read("first", "large")!;
  expect(saved.output.length).toBe(1024 * 1024);
  expect(saved.truncated).toBe(true);
  expect(saved.output.endsWith("end")).toBe(true);
  db.prepare("UPDATE local_commands SET created=0").run();
  expect(log.read("first", "large")).toBeNull();
  log.start("other", "fresh", "bash", "call", "pwd").finish();
  const reopened = new LocalCommands(db);
  expect(reopened.read("other", "fresh")?.command).toBe("pwd");
  expect(db.prepare("SELECT count(*) FROM local_commands").pluck().get()).toBe(1);
  db.close();
});

it("reads structured shell and serialized check receipts without publishing stdout", () => {
  const db = new Database(":memory:");
  const log = new LocalCommands(db);
  const recorder = new ActivityRecorder("/work", undefined, [], { log, owner: "task", configuredCommand: () => "pnpm lint" });
  for (const [name, result, code] of [
    ["bash", { structuredContent: { output: "PRIVATE", exit_code: 127 }, content: [] }, 127],
    ["bash", { details: { output: "PRIVATE", code: 3 }, content: [] }, 3],
    ["run_check", { content: [{ type: "text", text: JSON.stringify({ exitCode: 0, output: "PRIVATE" }) }] }, 0],
  ] as const) {
    const args = name === "run_check" ? { phase: "source" } : { command: "pnpm run test && echo PRIVATE" };
    const start = recorder.start({ type: "tool_execution_start", toolName: name, toolCallId: "call", args });
    const trace = recorder.end({ type: "tool_execution_end", toolName: name, toolCallId: "call", isError: false, result });
    expect(trace).toMatchObject({ id: start.id, status: code ? "failed" : "completed", exitCode: code });
    expect(JSON.stringify(trace)).not.toContain("PRIVATE");
    expect(log.read("task", start.id)).toEqual({ command: args.command ?? "pnpm lint", exitCode: code, output: "PRIVATE" });
  }
  const pending = recorder.start({ type: "tool_execution_start", toolName: "bash", toolCallId: "live", args: { command: "pwd" } });
  recorder.update({ type: "tool_execution_update", toolName: "bash", toolCallId: "live", args: {}, partialResult: { content: [{ type: "text", text: "/work" }] } });
  recorder.close();
  expect(log.read("task", pending.id)).toEqual({ command: "pwd", output: "/work" });
  db.close();
});
