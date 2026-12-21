import { expect, it, onTestFinished, vi } from "vitest";
import { InvestigationGroup, InvestigationPool, type InvestigationInput } from "../src/engine/investigation.js";
import { toolData } from "./fakes.js";

function fixture(options?: ConstructorParameters<typeof InvestigationGroup>[1]) {
  const children: (InvestigationInput & PromiseWithResolvers<string>)[] = [];
  const group = new InvestigationGroup(input => {
    const result = Promise.withResolvers<string>();
    children.push({ ...input, ...result });
    return result.promise;
  }, options);
  onTestFinished(async () => {
    children.forEach(child => child.resolve("done"));
    await group.close();
  });
  const tools = group.tools();
  async function call(name: string, args: unknown = {}, signal?: AbortSignal) {
    const definition = tools.find(t => t.name === name)!;
    return toolData(await definition.execute("call", args, signal, undefined, {} as never));
  }
  const spawn = (name: string) => call("spawn_agent", { name, goal: "调查 " + name });
  return { group, children, spawn, call };
}

it("runs three investigations independently, limits dispatch and never exposes raw provider failures", async () => {
  const { children, spawn, call } = fixture();
  await Promise.all(["orders", "refunds", "tests"].map(spawn));
  expect(children).toHaveLength(3);
  await expect(spawn("extra")).rejects.toMatchObject({ code: "INVESTIGATION_LIMIT" });
  const waiting = call("wait_agent");
  children[0]!.resolve("order evidence");
  children[1]!.reject(new Error("private credential"));
  children[2]!.resolve("a".repeat(5000));
  const result = await waiting;
  expect(result).toMatchObject({ timedOut: false, agents: [
    { status: "completed", result: "order evidence" }, { status: "failed" },
    { status: "completed", result: expect.stringContaining("已截断") },
  ] });
  expect(JSON.stringify(result)).not.toContain("private credential");
  expect(JSON.stringify(await call("list_agents"))).not.toContain("order evidence");
});

it("addresses supplements to just one execution, with no replay or delivery after cancellation", async () => {
  const { children, spawn, call } = fixture();
  await spawn("same");
  await spawn("same");
  const [first, second] = children;
  const id = first!.id;
  await expect(fixture().call("send_agent_message", { id, message: "x" }))
    .rejects.toMatchObject({ code: "INVESTIGATION_UNKNOWN" });
  expect(await call("send_agent_message", { id, message: "check API v2" })).toMatchObject({ queued: true });
  expect(second!.takeMessages()).toEqual([]);
  expect(first!.takeMessages()).toEqual(["check API v2"]);
  expect(first!.takeMessages()).toEqual([]);
  await call("send_agent_message", { id, message: "pending" });
  await call("cancel_agent", { id });
  expect(first!.takeMessages()).toEqual([]);
  expect(first!.signal.aborted).toBe(true);
  expect(second!.signal.aborted).toBe(false);
  await expect(call("send_agent_message", { id, message: "late" }))
    .rejects.toMatchObject({ code: "INVESTIGATION_ENDED" });
  first!.resolve("late result");
  expect(await call("wait_agent", { id })).toEqual(expect.objectContaining({
    agents: [expect.objectContaining({ status: "cancelled", pendingMessages: 1 })],
  }));
  expect(JSON.stringify(await call("wait_agent", { id }))).not.toContain("late result");
});

it("keeps the project slot until actual cleanup even if Main already cancelled", async () => {
  const pool = new InvestigationPool(1);
  const a = fixture({ pool }), b = fixture({ pool });
  await a.spawn("A");
  const closing = a.group.close();
  expect(a.children[0]!.signal.aborted).toBe(true);
  await expect(a.spawn("late")).rejects.toMatchObject({ code: "INVESTIGATION_ENDED" });
  await expect(b.spawn("B")).rejects.toMatchObject({ code: "INVESTIGATION_BUSY" });
  a.children[0]!.resolve("late result");
  await closing;
  expect(await b.spawn("B")).toMatchObject({ status: "running" });
});

it("bounds close even if a provider ignores cancellation, and bills only until cleanup", async () => {
  vi.useFakeTimers();
  try {
    const pool = new InvestigationPool(1);
    const a = fixture({ pool }), b = fixture({ pool });
    await a.spawn("A");
    const child = a.children[0]!;
    const closing = a.group.close();
    await vi.advanceTimersByTimeAsync(5000);
    await closing;
    await expect(b.spawn("B")).rejects.toMatchObject({ code: "INVESTIGATION_BUSY" });
    child.reportTokens(10);
    child.resolve("late");
    await vi.advanceTimersByTimeAsync(0);
    child.reportTokens(5);
    expect(await a.call("list_agents")).toMatchObject({ tokens: 10 });
    expect(await b.spawn("B")).toMatchObject({ status: "running" });
    b.children[0]!.resolve("done");
    await b.group.close();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("counts token deltas across children and cancels the remaining batch at the budget", async () => {
  const { children, spawn, call } = fixture({ tokenBudget: 10 });
  await spawn("A");
  await spawn("B");
  children[0]!.reportTokens(6);
  children[1]!.reportTokens(-100);
  children[1]!.reportTokens(4);
  expect(children.every(child => child.signal.aborted)).toBe(true);
  expect(await call("wait_agent")).toMatchObject({ timedOut: false, tokens: 10, agents: [
    { status: "cancelled", tokens: 6 }, { status: "cancelled", tokens: 4 },
  ] });
  await expect(spawn("C")).rejects.toMatchObject({ code: "INVESTIGATION_ENDED" });
});

it("separates wait timeouts and caller interruption from the group's hard deadline", async () => {
  vi.useFakeTimers();
  try {
    const { children, spawn, call } = fixture({ timeoutMs: 100 });
    await spawn("A");
    const waiting = call("wait_agent", { timeoutMs: 20 });
    await vi.advanceTimersByTimeAsync(20);
    expect(await waiting).toMatchObject({ timedOut: true, agents: [{ status: "running" }] });
    const controller = new AbortController();
    const aborted = call("wait_agent", {}, controller.signal);
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    expect(children[0]!.signal.aborted).toBe(false);
    const final = call("wait_agent");
    await vi.advanceTimersByTimeAsync(80);
    expect(children[0]!.signal.aborted).toBe(true);
    expect(await final).toMatchObject({ timedOut: false, agents: [{ status: "cancelled", reason: "本轮调查超时" }] });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("rejects unexpected authority, invalid assignments and excessive supplements before execution", async () => {
  const { children, spawn, call } = fixture();
  await expect(call("spawn_agent", { name: "A", goal: "look", tools: ["write"] })).rejects.toThrow();
  await expect(call("spawn_agent", { name: "A", goal: "x".repeat(4001) })).rejects.toThrow();
  expect(children).toHaveLength(0);
  await spawn("A");
  const supplement = () => call("send_agent_message", { id: children[0]!.id, message: "a" });
  for (let i = 0; i < 8; i++) await supplement();
  await expect(supplement()).rejects.toMatchObject({ code: "INVESTIGATION_INBOX_FULL" });
});
