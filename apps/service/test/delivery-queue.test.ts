import assert from "node:assert/strict";
import test from "node:test";
import { DeliveryQueue } from "../src/workflow/delivery-queue.js";

test("a cancelled waiter cannot let the next delivery overlap a project recheck", async () => {
  const queue = new DeliveryQueue();
  const gate = Promise.withResolvers<void>();
  const controller = new AbortController();
  const signal = new AbortController().signal;
  const order: string[] = [];
  const wait = () => order.push("waiting");
  const first = queue.run("project", signal, async () => {
    order.push("first");
    await gate.promise;
    throw new Error("failed recheck");
  }, wait);
  const second = queue.run("project", controller.signal, async () => assert.fail(), wait);
  controller.abort();
  await assert.rejects(second, /abort/i);
  const last = queue.run("project", signal, async () => order.push("last"), wait);
  await queue.run("other", signal, async () => order.push("other"), wait);
  assert.deepEqual(order, ["first", "waiting", "waiting", "other"]);
  gate.resolve();
  await assert.rejects(first, /failed recheck/);
  await last;
  assert.equal(order.at(-1), "last");
});
