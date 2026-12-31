import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WorkerPool, validateAssignments } from "../src/workflow/orchestration.js";

const job = (id: string, dependsOn: string[] = [], writePaths: string[] = []) => ({
  id, dependsOn, writePaths, goal: id, title: id,
});
const cwd = process.cwd();

for (const slots of [3, 8] as const) {
  test("appended work wakes the pool and shares " + slots + " slots", async () => {
    const workers = await validateAssignments(cwd, [job("first")]);
    const pool = new WorkerPool({ round: 1, workers }, () => {}, text => text, [], slots);
    const full = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let running = 0;
    let peak = 0;
    let evidence: string | undefined;
    const result = pool.run(AbortSignal.timeout(3000), async (worker, dependencies) => {
      peak = Math.max(peak, ++running);
      if (running === slots) full.resolve();
      if (worker.id === "last") evidence = dependencies[0].evidence;
      await release.promise;
      running--;
      return worker.id;
    });
    assert.equal(pool.busy, true);
    assert.equal(pool.wait(), result);
    const additions = await validateAssignments(cwd, [
      ...Array.from({ length: slots }, (_, index) => job("added" + index)), job("last", ["first"]),
    ], [], workers);
    pool.enqueue(additions);
    assert.throws(() => pool.enqueue(additions));
    await assert.rejects(validateAssignments(cwd, [job("first")], [], workers), { code: "DUPLICATE_WORKER" });
    await Promise.race([full.promise, result]);
    assert.equal(running, slots);
    release.resolve();
    assert.equal(await pool.wait(), pool.team);
    assert.equal(peak, slots);
    assert.equal(evidence, "first");
    assert.equal(pool.busy, false);
    assert.ok(workers.every(worker => worker.assignmentId && worker.status === "completed"));
    assert.equal(new Set(workers.map(item => item.assignmentId)).size, workers.length);
    assert.throws(() => pool.enqueue([]), { code: "WORKER_CHANGED" });
  });
}

test("shell jobs share slots with unrelated writes and reads, while conflicting writes serialize", async () => {
  await assert.rejects(validateAssignments(cwd, [{ ...job("bad"), shell: true }]), { code: "WORKER_SHELL" });
  const workers = await validateAssignments(cwd, [
    { ...job("shell", [], ["out"]), shell: true },
    { ...job("nested", [], ["out/generated.js"]), shell: true },
    { ...job("other", [], ["other"]), shell: true },
    job("read"),
  ]);
  const pool = new WorkerPool({ round: 2, workers }, () => {}, text => text);
  const snapshots: string[][] = [];
  await pool.run(AbortSignal.timeout(3000), async worker => {
    snapshots.push(workers.filter(item => item.status === "running").map(item => item.id));
    await delay(1);
    return worker.id;
  });
  assert.ok(snapshots.some(ids => ["shell", "other", "read"].every(id => ids.includes(id))));
  assert.ok(!snapshots.some(ids => ids.includes("shell") && ids.includes("nested")));
  assert.ok(workers.every(worker => worker.status === "completed"));
});

test("failure and cancellation propagate to appended dependents while independent work drains", async () => {
  const workers = await validateAssignments(cwd, [job("fail"), job("cancel")]);
  const pool = new WorkerPool({ round: 1, workers }, () => {}, text => text);
  const release = Promise.withResolvers<void>();
  pool.run(AbortSignal.timeout(3000), async worker => {
    await release.promise;
    if (worker.id === "fail") throw new Error("failed");
    return worker.id;
  });
  pool.enqueue(await validateAssignments(cwd, [job("a", ["fail"]), job("b", ["cancel"]), job("ok")], [], workers));
  pool.cancel("cancel", 1);
  release.resolve();
  await pool.wait();
  assert.deepEqual(workers.map(worker => worker.status), ["failed", "cancelled", "cancelled", "cancelled", "completed"]);
});

test("stop aborts child execution, drains cleanup and rejects wait even if dispatch was detached", async () => {
  const workers = await validateAssignments(cwd, [job("a"), job("b", ["a"])]);
  const pool = new WorkerPool({ round: 1, workers }, () => {}, text => text);
  const started = Promise.withResolvers<void>();
  let drained = false;
  pool.run(AbortSignal.timeout(3000), async (_worker, _dependencies, signal) => {
    started.resolve();
    try {
      return await delay(1000, "unexpected", { signal });
    } finally {
      await delay(5);
      drained = true;
    }
  });
  await started.promise;
  pool.stop();
  await delay(15);
  await assert.rejects(pool.wait(), { name: "AbortError" });
  assert.equal(drained, true);
  assert.equal(pool.busy, false);
  assert.ok(workers.every(item => item.status === "cancelled"));
});

test("a late dependency chain starts in the first wave without reordering the team", async () => {
  const workers = await validateAssignments(cwd, [
    job("first"), job("second"), job("third"), job("integration", ["api"]),
    job("api", ["contract"]), job("contract"),
  ]);
  const original = workers.map(worker => worker.id);
  const pool = new WorkerPool({ round: 1, workers }, () => {}, text => text);
  const started: string[] = [];
  await pool.run(AbortSignal.timeout(3000), async worker => {
    started.push(worker.id);
    return worker.id;
  });
  assert.deepEqual(started.slice(0, 3), ["contract", "first", "second"]);
  assert.ok(started.indexOf("api") < started.indexOf("integration"));
  assert.deepEqual(workers.map(worker => worker.id), original);
});
