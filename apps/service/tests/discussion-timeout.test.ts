import { afterEach, expect, it, vi } from "vitest";
import { discussionTimeout } from "../src/workflow/discussion-timeout.js";

afterEach(() => vi.useRealTimers());

it("keeps a productive conversation alive past ten minutes and expires only on silence", () => {
  vi.useFakeTimers();
  const watch = discussionTimeout();
  for (let i = 0; i < 12; i++) {
    vi.advanceTimersByTime(9 * 60_000);
    watch.progress();
  }
  vi.advanceTimersByTime(599_999);
  expect(watch.signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(watch.signal.aborted).toBe(true);
  watch.progress();
  expect(vi.getTimerCount()).toBe(0);
});

it("allows a silent local check its process budget and restarts the idle clock on completion", () => {
  vi.useFakeTimers();
  const watch = discussionTimeout();
  vi.advanceTimersByTime(590_000);
  watch.progress(true);
  watch.progress(); // Other activity must not shorten the running check's budget.
  vi.advanceTimersByTime(30 * 60_000);
  expect(watch.signal.aborted).toBe(false);
  watch.progress(false);
  vi.advanceTimersByTime(599_999);
  expect(watch.signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(watch.signal.aborted).toBe(true);
});

it("removes the timer when the operation stops and ignores late events", () => {
  vi.useFakeTimers();
  const watch = discussionTimeout();
  watch.progress(true);
  watch.close();
  watch.progress();
  expect(vi.getTimerCount()).toBe(0);
});
