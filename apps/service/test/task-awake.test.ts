import assert from "node:assert/strict";
import { test } from "node:test";
import { TaskAwake } from "../src/task-awake.js";
import { fakeAwake } from "./task-awake-fixture.js";

test("parallel tasks share idle sleep protection until the last job settles", () => {
  const { awake, processes, warnings } = fakeAwake();
  const releaseA = awake.acquire(new AbortController().signal)!;
  const releaseB = awake.acquire(new AbortController().signal)!;
  assert.equal(processes.length, 1);
  assert.ok(processes[0]!.unreferenced);
  releaseA();
  releaseA();
  assert.equal(processes[0]!.kills, 0);
  releaseB();
  assert.equal(processes[0]!.kills, 1);
  awake.acquire(new AbortController().signal);
  processes[0]!.emit("exit", null, "SIGTERM");
  awake.close();
  assert.equal(processes[1]!.kills, 1);
  assert.deepEqual(warnings, []);
});

test("a question keeps protection while Workers run and resumes it only when necessary", async () => {
  const { awake, processes } = fakeAwake();
  const { signal } = new AbortController();
  const release = awake.acquire(signal)!;
  const answer = Promise.withResolvers<string>();
  const work = Promise.withResolvers<void>();
  const response = awake.waitForUser(signal, answer.promise, work.promise);
  assert.equal(processes[0]!.kills, 0);
  work.resolve();
  await work.promise;
  assert.equal(processes[0]!.kills, 1);
  answer.resolve("continue");
  assert.equal(await response, "continue");
  const other = Promise.withResolvers<void>();
  await awake.waitForUser(signal, Promise.resolve(), other.promise);
  other.resolve();
  await other.promise;
  assert.equal(processes.length, 2);
  assert.equal(processes[1]!.kills, 0);
  release();
  assert.equal(processes[1]!.kills, 1);
});

test("cancelling or closing while awaiting an answer cannot restart caffeinate", async () => {
  for (const action of ["cancel", "close"]) {
    const { awake, processes } = fakeAwake();
    const controller = new AbortController();
    const release = awake.acquire(controller.signal)!;
    const answer = Promise.withResolvers<void>();
    const pending = awake.waitForUser(controller.signal, answer.promise);
    if (action === "cancel") controller.abort();
    else awake.close();
    answer.reject(new Error("stopped"));
    await assert.rejects(pending, /stopped/);
    release();
    assert.deepEqual(processes.map(child => child.kills), [1]);
  }
});

test("launch failures and early exits warn without blocking work or restarting in a loop", () => {
  const { awake, processes, warnings } = fakeAwake();
  const release = awake.acquire(new AbortController().signal)!;
  processes[0]!.emit("error", new Error("ENOENT"));
  processes[0]!.emit("exit", 1);
  assert.match(warnings[0]!, /ENOENT/);
  assert.equal(processes.length, 1);
  release();
  awake.acquire(new AbortController().signal);
  processes[1]!.emit("exit", null, "SIGKILL");
  assert.match(warnings[1]!, /SIGKILL/);
  awake.close();
  const blocked = new TaskAwake(message => warnings.push(message), "darwin", () => { throw new Error("denied"); });
  blocked.acquire(new AbortController().signal)?.();
  assert.match(warnings[2]!, /denied/);
});

test("other platforms and already cancelled tasks never launch caffeinate", () => {
  const linux = fakeAwake("linux");
  linux.awake.acquire(new AbortController().signal);
  assert.equal(linux.processes.length, 0);
  const mac = fakeAwake();
  mac.awake.acquire(AbortSignal.abort());
  assert.equal(mac.processes.length, 0);
});
