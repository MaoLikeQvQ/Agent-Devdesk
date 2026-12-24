import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Task } from "@agent-devdesk/contracts";
import type { EditMode } from "@agent-devdesk/contracts/engine/session-edits.js";
import { git } from "../src/workspace/commands.js";
import { sharedDiagnostics } from "../src/workflow/shared-diagnostics.js";

async function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "diagnostics-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file: string, text: string) => writeFileSync(join(root, file), text);
  await git(root, ["init", "-b", "main"]);
  await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false",
    "commit", "--allow-empty", "-m", "fixture"]);
  const task: Task = {
    id: "id", projectId: "project", title: "test", goal: "test", status: "implementing", revision: 1, createdAt: "", updatedAt: "",
    workspaceMode: "shared", worktree: root, targetBranch: "main", baseSha: await git(root, ["rev-parse", "HEAD"]),
  };
  const controller = new AbortController();
  const records: unknown[] = [];
  let mode: EditMode = "smart";
  const options = {
    assertIdle: () => {}, editMode: () => mode, redact: (text: string) => text.replaceAll("PRIVATE", "***"),
    record: (details: unknown) => records.push(details),
  };
  assert.deepEqual(sharedDiagnostics({ ...task, workspaceMode: "isolated" }, controller.signal, options), []);
  for (const restricted of ["ask", "smart"] as const) {
    mode = restricted;
    assert.deepEqual(sharedDiagnostics(task, controller.signal, options).map(tool => tool.name), ["inspect_workspace"]);
  }
  mode = "full";
  const [inspect, targeted] = sharedDiagnostics(task, controller.signal, options);
  // A capability exposed before a downgrade must still check current permission.
  mode = "smart";
  const invoke = async (tool: typeof inspect, args: object) =>
    (await tool.execute("test", args, controller.signal, undefined, {} as never)).details;
  return { root, write, task, records, controller, full: () => { mode = "full"; }, inspect: () => invoke(inspect, {}),
    check: (args: object) => invoke(targeted, args) };
}

test("diagnostics report real Git states without touching the index, private paths or scripts", async t => {
  const f = await fixture(t);
  f.write("both spaces.ts", "a");
  await git(f.root, ["add", "both spaces.ts"]);
  f.write("both spaces.ts", "ab");
  f.write(".env", "private");
  f.write("new.ts", "c");
  const before = readFileSync(join(f.root, ".git/index"));
  assert.partialDeepStrictEqual(await f.inspect(), {
    head: f.task.baseSha, branch: "main", matchesBase: true, staged: ["both spaces.ts"], unstaged: ["both spaces.ts"],
    untracked: ["new.ts"], conflicts: [], omitted: 1,
  });
  assert.deepEqual(readFileSync(join(f.root, ".git/index")), before);
  await git(f.root, ["config", "filter.test.clean", "exit 1"]);
  await assert.rejects(f.inspect(), /过滤器/);
});

test("targeted tests require current permission and an allowed script or local test path, and preserve redacted failure output", async t => {
  const f = await fixture(t);
  f.write("package.json", JSON.stringify({ scripts: { typecheck: "node failure.cjs" } }));
  f.write("failure.cjs", "console.error('FAILED: PRIVATE'); process.exit(7)");
  await assert.rejects(f.check({ check: "typecheck" }), /未授权/);
  f.full();
  for (const args of [{ check: "test;rm" }, { check: "typecheck", command: "sh" }, { check: "test-file", file: "../outside.test.ts" },
    { check: "test-file", file: "apps/service/test/name.test.ts;command" }, { check: "test-file", file: "apps/service/src/a.test.ts" }])
    await assert.rejects(f.check(args));
  if (process.platform !== "win32") {
    mkdirSync(join(f.root, "apps/service/test"), { recursive: true });
    symlinkSync(join(f.root, "failure.cjs"), join(f.root, "apps/service/test/symlink.test.ts"));
    await assert.rejects(f.check({ check: "test-file", file: "apps/service/test/symlink.test.ts" }), /符号链接/);
  }
  assert.deepEqual(f.records, []);
  const failure = await f.check({ check: "typecheck" }) as { output: string };
  assert.partialDeepStrictEqual(failure, { phase: "diagnostic", success: false });
  assert.match(failure.output, /FAILED: \*\*\*/);
  assert.doesNotMatch(failure.output, /PRIVATE/);
  assert.deepEqual(f.records, [failure]);
  f.controller.abort();
  await assert.rejects(f.check({ check: "typecheck" }), /aborted/);
});
