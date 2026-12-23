import { setTimeout as wait } from "node:timers/promises";
import type { Runtime } from "../src/engine/runtime.js";
import type { Store } from "../src/engine/store.js";

export async function teach(runtime: Runtime, store: Store, messages: string[]) {
  for (const text of messages) {
    const session = store.createSession("Main");
    const user = store.message(session.id, "user", text);
    store.message(session.id, "assistant", "收到", { anchorUserMessageId: user.id });
  }
  // The queue can be empty before the collector has observed the new events.
  const target = store.lastSeq;
  const knowledge = runtime.knowledge;
  const cursor = knowledge.index.db.prepare("SELECT afterSeq FROM learning_cursor").pluck();
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const state = knowledge.status();
    if (state.failed || state.error) throw new Error(state.error ?? "学习作业失败");
    if (Number(cursor.get()) >= target && !state.running && !state.pending) return;
    await wait(25);
  }
  throw new Error("学习队列未完成，无法评估自动选取");
}
