import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { run } from "../src/workspace/commands.js";
import { sessionCommandTimeout } from "../src/workspace/session-policy.js";

const options = { cwd: tmpdir(), cleanupGroup: true };
const detached = `
  const sub = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{},5200)'],
    { detached: true, stdio: ['ignore','inherit','inherit'] });
  console.log('sub', sub.pid); sub.unref();`;
const unix = process.platform !== "win32";

for (const cancel of [false, true]) {
  test(`${cancel ? 'cancel' : 'timeout'} reaps the detached pipe holder without touching a sibling`, { skip: !unix }, async t => {
    const sibling = spawn(process.execPath, ["-e", "setTimeout(()=>{},7000)"], { detached: true, stdio: "ignore" });
    t.after(() => { sibling.kill(); });
    const controller = new AbortController();
    let output = "";
    const start = Date.now();
    if (cancel) setTimeout(() => controller.abort(), 440);
    await assert.rejects(run(process.execPath, ["-e", detached + "setTimeout(()=>{},5800)"], {
      ...options, timeout: cancel ? 8000 : 440, signal: controller.signal, onChunk: chunk => { output += chunk; },
    }), cancel ? { name: "AbortError" } : { code: "COMMAND_TIMEOUT" });
    const elapsed = Date.now() - start;
    t.diagnostic(`${elapsed} ms (440 ms trigger)`);
    assert.ok(elapsed < 3000);
    const pid = Number(/^sub (\d+)/.exec(output)?.[1]);
    assert.ok(pid > 1);
    await sleep(100);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(sibling.exitCode, null);
    assert.equal(sibling.signalCode, null);
    assert.equal(process.kill(sibling.pid!, 0), true);
  });
}

test("an exited parent cannot hold cancellation open through an inherited pipe", { skip: !unix }, async () => {
  const start = Date.now();
  // The writer is no longer attributable. It self-expires; only close our end.
  await assert.rejects(run(process.execPath, ["-e", detached + "process.exit(0)"], { ...options, timeout: 440 }),
    { code: "COMMAND_TIMEOUT" });
  assert.ok(Date.now() - start < 3000);
});

test("a silent session check retains the full budget; TERM resistance has a bounded stop", { skip: !unix }, async () => {
  assert.equal(sessionCommandTimeout, 30 * 60_000);
  const start = Date.now();
  await assert.rejects(run(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setTimeout(()=>{},5200)"],
    { ...options, timeout: 440 }), { code: "COMMAND_TIMEOUT" });
  assert.ok(Date.now() - start < 3000);
  assert.deepEqual(await run(process.execPath, ["-e", "setTimeout(()=>{},120)"], { ...options, timeout: sessionCommandTimeout }),
    { code: 0, output: "" });
});
