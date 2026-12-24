import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import { LocalCommands } from "../src/local-commands.js";
import { executeCheck, processState, savedReceipt, type ProcessIdentity } from "../src/workspace/check-process.js";

const unix = { skip: process.platform === "win32" };
function fixture(t: TestContext, body: string) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "check-process-")));
  const root = join(temp, "project");
  const bin = join(temp, "bin");
  mkdirSync(root);
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  writeFileSync(join(root, "package.json"), "{}");
  // Execute a real, countable child without invoking the host's package manager.
  writeFileSync(join(bin, "pnpm"), `#!/usr/bin/env node
    const fs = require("node:fs");
    fs.appendFileSync("count", process.argv.slice(2).join(" ") + "\\n");
    ${body}\n`, { mode: 0o755 });
  const file = join(temp, "data.sqlite");
  const db = new Database(file);
  const commands = new LocalCommands(db);
  const controller = new AbortController();
  const path = process.env.PATH;
  process.env.PATH = bin;
  t.after(() => {
    controller.abort();
    if (path === undefined) delete process.env.PATH; else process.env.PATH = path;
    if (db.open) db.close();
    rmSync(temp, { recursive: true, force: true });
  });
  const options: Parameters<typeof executeCheck>[0] = {
    commands, owner: randomUUID(), id: randomUUID(), root, command: "pnpm test", timeoutMs: 10_000,
    signal: controller.signal, beforeSpawn() {}, onStart() {}, onProgress() {},
  };
  return { options, controller, db, file, count: join(root, "count") };
}

test("one attempt persists bounded batches, keeps process identity and settles once across database reopens", unix, async t => {
  const { options, db, file, count } = fixture(t, `
    process.stdout.write("x".repeat(1100000) + "PRIVATE-BATCH");
    const interval = setInterval(() => {
      if (!fs.existsSync("release")) return;
      clearInterval(interval);
      process.stderr.write("PRIVATE-END");
    }, 20);`);
  const { commands, owner, id, root } = options;
  const second = new Database(file);
  t.after(() => { second.close(); });
  const reopened = new LocalCommands(second);
  const order: string[] = [];
  const progress: number[] = [];
  const identities: ProcessIdentity[] = [];
  const result = executeCheck({ ...options,
    beforeSpawn() { order.push("gate"); },
    onStart(value) { order.push("start"); identities.push(JSON.parse(JSON.stringify(value))); },
    onProgress(at) { progress.push(at); },
  });
  const [identity] = identities;
  try {
    assert.deepEqual(order, ["gate", "start"]);
    assert.ok(identity);
    if (process.platform === "linux" || process.platform === "darwin") {
      assert.equal(processState(identity), "running");
      assert.equal(processState({ ...identity, startTime: "different" }), "unknown");
      assert.equal(processState({ ...identity, bootId: "different" }), "unknown");
      assert.equal(processState({ ...identity, startTime: undefined }), "unknown");
    }
    await assert.rejects(executeCheck({ ...options, commands: reopened }));
    for (let i = 0; i < 100 && !reopened.read(owner, id)?.output.endsWith("PRIVATE-BATCH"); i++) await delay(40);
    assert.ok(progress.length > 0);
    const batch = reopened.read(owner, id)!;
    assert.ok(batch.output.endsWith("PRIVATE-BATCH"));
    assert.equal(batch.truncated, true);
    assert.equal(batch.output.length, 1024 * 1024);
    assert.equal(commands.read(owner, id, "live")?.output.length, 32768);
    assert.equal(commands.read(owner, id, "progress")?.progress?.timeoutMs, options.timeoutMs);
    assert.deepEqual(reopened.read(owner, id, "progress"), { output: "" });
    assert.equal(reopened.read("wrong", id), null);
    assert.equal(savedReceipt(reopened, owner, id), undefined);
  } finally {
    writeFileSync(join(root, "release"), "");
    await result;
  }
  const receipt = await result;
  assert.deepEqual(receipt, { state: "success", endedAt: receipt.endedAt, exitCode: 0 });
  assert.equal(readFileSync(count, "utf8"), "test\n");
  if (process.platform === "linux" || process.platform === "darwin") assert.equal(processState(identity), "ended");
  db.close();
  const final = reopened.read(owner, id)!;
  assert.equal(final.progress, undefined);
  assert.ok(final.output.endsWith("PRIVATE-BATCHPRIVATE-END"));
  assert.equal(final.exitCode, 0);
  assert.deepEqual(savedReceipt(reopened, owner, id), receipt);
  assert.equal(savedReceipt(reopened, "wrong", id), undefined);
  assert.equal(savedReceipt(reopened, owner, randomUUID()), undefined);
  await assert.rejects(executeCheck({ ...options, commands: reopened }));
  assert.equal(readFileSync(count, "utf8"), "test\n");
  reopened.purge(owner);
  assert.equal(savedReceipt(reopened, owner, id), undefined);
  assert.equal(reopened.read(owner, id), null);
});

test("a nonzero exit is real; expiry and legacy logs never manufacture receipts", unix, async t => {
  const { options, db } = fixture(t, `process.stderr.write("PRIVATE-FAIL"); process.exitCode = 23;`);
  const { commands, owner, id } = options;
  const receipt = await executeCheck(options);
  assert.deepEqual(receipt, { state: "failed", endedAt: receipt.endedAt, exitCode: 23 });
  assert.deepEqual(commands.read(owner, id), { command: "pnpm test", output: "PRIVATE-FAIL", exitCode: 23 });
  assert.deepEqual(savedReceipt(commands, owner, id), receipt);
  db.prepare("UPDATE local_commands SET created=0 WHERE id=?").run(id);
  assert.equal(commands.read(owner, id), null);
  assert.equal(savedReceipt(commands, owner, id), undefined);
  commands.start(owner, "old", "bash", "call", "pwd").finish({ output: "home", exitCode: 0, failed: false, truncated: false });
  const reopened = new LocalCommands(db);
  assert.deepEqual(reopened.read(owner, "old"), { command: "pwd", output: "home", exitCode: 0 });
  assert.equal(savedReceipt(reopened, owner, "old"), undefined);
  assert.equal(db.prepare("SELECT count(*) FROM local_check_receipts").pluck().get(), 0);
});

for (const state of ["timeout", "stopped", "interrupted"] as const) {
  test(`${state} does not fabricate an exit code or discard output`, unix, async t => {
    const { options, controller, count } = fixture(t, `
      fs.writeSync(1, "PRIVATE-READY");
      ${state === "interrupted" ? 'process.kill(process.pid, "SIGKILL");' : "setTimeout(() => {}, 15000);"}`);
    const { commands, owner, id } = options;
    let progress = 0;
    const receipt = await executeCheck({ ...options, timeoutMs: state === "timeout" ? 1500 : 6000,
      onProgress() {
        progress++;
        if (state === "stopped" && commands.read(owner, id)?.output) controller.abort();
      },
    });
    assert.deepEqual(receipt, { state, endedAt: receipt.endedAt });
    assert.deepEqual(savedReceipt(commands, owner, id), receipt);
    assert.equal(commands.read(owner, id)?.output, "PRIVATE-READY");
    assert.equal(commands.read(owner, id)?.exitCode, undefined);
    assert.equal(readFileSync(count, "utf8"), "test\n");
    if (state !== "interrupted") assert.ok(progress > 0);
  });
}

test("denied shell syntax, a rejected dispatch gate and a missing executable cannot launch a check", unix, async t => {
  const { options, count } = fixture(t, "");
  const { commands, owner, root } = options;
  let starts = 0, gates = 0;
  for (const command of ["pnpm test && touch unexpected", "pnpm test", "npm test"]) {
    const id = randomUUID();
    const receipt = await executeCheck({ ...options, command, id,
      beforeSpawn() { gates++; if (command === "pnpm test") throw new Error("gate closed"); },
      onStart() { starts++; },
    });
    assert.equal(receipt.state, "failed");
    assert.equal(receipt.exitCode, undefined);
    assert.ok(commands.read(owner, id)?.error);
    assert.deepEqual(savedReceipt(commands, owner, id), receipt);
  }
  assert.equal(gates, 2);
  assert.equal(starts, 0);
  assert.equal(existsSync(count), false);
  assert.equal(existsSync(join(root, "unexpected")), false);
});

test("a silent process still checkpoints progress and stops if the scheduler cannot persist it", unix, async t => {
  const { options } = fixture(t, "setTimeout(() => {}, 15000);");
  const { commands, owner, id } = options;
  let ticks = 0;
  await assert.rejects(executeCheck({ ...options,
    onProgress() { ticks++; throw new Error("write failed"); },
  }), /无法记录/);
  assert.equal(ticks, 1);
  assert.equal(savedReceipt(commands, owner, id), undefined);
  assert.deepEqual(commands.read(owner, id), { command: "pnpm test", output: "" });
});

test("failed persistence cannot release a successful receipt or expose an in-memory success", unix, async t => {
  const { options, db } = fixture(t, "");
  const { owner, id, commands } = options;
  db.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON local_check_receipts
    BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END;`);
  await assert.rejects(executeCheck(options), /storage unavailable/);
  assert.equal(savedReceipt(commands, owner, id), undefined);
  assert.equal(commands.read(owner, id)?.exitCode, undefined);
  assert.equal(commands.read(owner, id)?.progress, undefined);
  const next = randomUUID();
  await assert.rejects(executeCheck({ ...options, id: next, onStart() { throw new Error("write failed"); } }), /无法记录/);
  assert.equal(savedReceipt(commands, owner, next), undefined);
});
