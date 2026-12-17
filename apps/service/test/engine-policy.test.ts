import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { actorWorkspace } from "../src/engine/workspace-policy.js";
import type { ActorInput } from "../src/engine/agents.js";
import type { Store } from "../src/engine/store.js";
import { serverConfig } from "../src/engine/config.js";
import { defaultRoles } from "../src/domain/domain.js";

test("workspace enforces active proposal, prototype, review and Worker file scopes", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "devdesk-tools-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  const config = serverConfig(cwd, join(root, "data"), 0);
  config.workspacePolicy = { tools: role => defaultRoles.find(item => item.id === role)!.tools };
  const task = { worktree: cwd, status: "running" };
  const scope = { confirmed: true, id: "Q-1" };
  const store = { task: () => task, currentScopeQuestion: () => scope } as unknown as Store;
  const actor = (role: ActorInput["role"], implementationWorker = false) => actorWorkspace(config, store, {
    role, name: role, sessionId: "S-1", taskId: role === "main" ? null : "T-1", cwd, tools: [],
    ownedPaths: ["src"], implementationWorker,
  }, root, [])!;
  const main = actor("main");
  assert.ok(!main.tools.includes("bash"));
  const session = join(config.dataDir, "sessions", "S-1");
  const plan = join(session, "planning", scope.id, "task-1234", "openspec", "changes", "task-1234");
  const prototype = join(session, "attachments", ".edit-page-v1");
  for (const path of [plan, prototype]) {
    mkdirSync(path, { recursive: true });
    assert.equal(await main.check("write", { path: join(path, "file") }), undefined);
  }
  scope.confirmed = false;
  for (const path of [join(plan, "file"), "source.md", join(session, "attachments", "page-v1", "index.html"), "../sibling"]) {
    assert.ok((await main.check("write", { path }))?.block);
  }
  assert.ok((await main.check("read", { path: ".git/config" }))?.block);
  const reviewer = actor("worker");
  assert.ok(!reviewer.tools.some(tool => ["edit", "write", "bash"].includes(tool)));
  const worker = actor("worker", true);
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(root, "other"), "unchanged");
  symlinkSync(join(root, "other"), join(cwd, "src", "link"));
  for (const path of ["src/link", ".git/config", "openspec/config.yaml", "other", "src/../../other"]) {
    assert.ok((await worker.check("edit", { path }))?.block);
  }
  assert.equal(await worker.check("write", { path: "src/new.ts" }), undefined);
  task.status = "pending_review";
  assert.ok((await worker.check("write", { path: "src/new.ts" }))?.block);
  assert.ok((await worker.check("bash", { command: "echo stopped" }))?.block);
});
