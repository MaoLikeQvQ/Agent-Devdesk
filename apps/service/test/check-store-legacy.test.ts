import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { Store as EngineStore } from "../src/engine/store.js";
import { Store as WorkspaceStore } from "../src/storage/store.js";
import { workspaceIdentity } from "../src/workspace/check-inputs.js";
import type { Plan } from "../src/workspace/check-graph.js";
import { CheckStore } from "../src/workspace/check-store.js";
import { SessionEditing } from "../src/workspace/session-edits.js";

for (const kind of ["workspace", "engine"]) {
  test(kind + " reopens legacy commands and checks without losing plan ownership, operation deduplication or attempt constraints", t => {
    const data = realpathSync(mkdtempSync(join(tmpdir(), "legacy-store-")));
    t.after(() => rmSync(data, { recursive: true, force: true }));
    const root = join(data, "project"), path = join(data, "data.sqlite");
    mkdirSync(root);
    const legacy = new Database(path);
    legacy.exec(`CREATE TABLE session_edit_runs(id TEXT PRIMARY KEY, root TEXT NOT NULL,
      session TEXT NOT NULL, messageId TEXT NOT NULL, startedAt TEXT NOT NULL, endedAt TEXT,
      status TEXT NOT NULL, checks TEXT NOT NULL DEFAULT '[]');
      CREATE TABLE local_commands(id TEXT PRIMARY KEY, owner TEXT NOT NULL, created INTEGER NOT NULL, detail TEXT NOT NULL)`);
    const old = { command: "pnpm typecheck", exitCode: 2, success: false };
    const now = new Date().toISOString();
    legacy.prepare("INSERT INTO session_edit_runs VALUES('old',?,'main','message',?,?,'failed',?)")
      .run(root, now, now, JSON.stringify([old]));
    legacy.prepare("INSERT INTO local_commands VALUES('trace','main',?,?)")
      .run(Date.now(), JSON.stringify({ output: "old failure", exitCode: 2 }));
    legacy.close();

    const plan: Plan = {
      id: "plan", session: "main", project: "project", root, messageId: "new",
      identity: workspaceIdentity(root), intent: "paused", version: 1, createdAt: Date.now(),
      steps: [{ key: "A", kind: "typecheck", dependsOn: [], attempts: [] }, { key: "B", kind: "test", dependsOn: [], attempts: [] }],
    };
    for (const first of [true, false]) {
      const store = kind === "engine" ? new EngineStore(path) : new WorkspaceStore(path);
      const db = store instanceof EngineStore ? store.raw : store.db;
      const editing = new SessionEditing(db, [], () => ({ root, busy: false, project: "project", grants: ["write"] }), store.localCommands);
      try {
        const plans = new CheckStore(db);
        assert.deepEqual(editing.state("main").runs.map(run => run.checks), [[old]]);
        assert.deepEqual(store.localCommands.read("main", "trace"), { output: "old failure", exitCode: 2 });
        assert.equal(plans.find("project", "main", "message"), undefined);
        if (first) {
          plans.insert(plan);
          assert.throws(() => plans.insert({ ...plan, id: "duplicate" }), /UNIQUE/);
          plans.change("plan", p => p.steps[0].attempts.push({
            id: "one", sequence: 1, state: "starting", validity: "unknown", timeoutMs: 1000,
          }));
          assert.throws(() => plans.change("plan", p => p.steps[1].attempts.push({
            id: "two", sequence: 1, state: "running", validity: "unknown", timeoutMs: 1000,
          })), /UNIQUE/);
          assert.equal(plans.owner("two"), undefined);
          plans.change("plan", p => { p.steps[0].attempts[0].state = "failed"; });
          // Expiration of unrelated legacy rows must not purge the new plan or its operations.
          db.prepare("INSERT INTO local_commands VALUES('expired','main',0,'{}')").run();
          db.prepare("INSERT INTO session_edit_runs VALUES('expired',?,'main','expired',?,'2000-01-01','failed','[]')").run(root, now);
        }
        assert.equal(plans.operation("plan", "op", "pause"), first);
        assert.throws(() => plans.operation("plan", "op", "resume"), /检查计划已变化/);
        assert.deepEqual(plans.owner("one"), { project: "project", session: "main" });
        assert.deepEqual(plans.list("project", "main"), ["plan"]);
        assert.deepEqual(plans.list("other", "main"), []);
        assert.deepEqual(plans.list("project", "other"), []);
        assert.equal(plans.load("plan").steps[0].attempts[0].state, "failed");
        if (!first) assert.equal(store.localCommands.read("main", "expired"), null);
      } finally {
        editing.close();
        if (store instanceof EngineStore) store.close();
        else db.close();
      }
    }
  });
}
