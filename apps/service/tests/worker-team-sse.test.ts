import { expect, it } from "vitest";
import { Store } from "../src/engine/store.js";

it("emits only changed worker activity notifications without private details", () => {
  const store = new Store(":memory:");
  const events: unknown[] = [];
  const off = store.onEvent(event => events.push(event));
  try {
    for (let i = 0; i < 160; i++) store.saveWorkerActivity("T", "W", { current: null, lastActivityAt: String(i) });
    store.saveWorkerActivity("T", "W", { current: null, lastActivityAt: "159" });
    expect(events).toHaveLength(160);
    expect(JSON.stringify(events)).not.toContain("lastActivityAt");
  } finally {
    off();
    store.close();
  }
});
