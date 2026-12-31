import { normalizeContext } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { SummaryBudget } from "../src/engine/context-budget.js";

it("adds the compaction budget once without rewriting earlier turns across retries", () => {
  const budget = new SummaryBudget();
  const { signal } = new AbortController();
  const messages = Array.from({ length: 100 }, (_, timestamp) => ({ role: "user" as const, content: `turn ${timestamp}`, timestamp }));
  budget.prepare({ signal, preparation: { isSplitTurn: false, messagesToSummarize: messages } } as Parameters<SummaryBudget["prepare"]>[0], 4096);
  const model = { maxTokens: 4096 } as Parameters<SummaryBudget["request"]>[0];
  const context = normalizeContext({ messages });
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = budget.request(model, context, { signal }).context.messages;
    expect(result[0]).toBe(messages[0]);
    expect(JSON.stringify(result).match(/Keep the complete summary/g)).toHaveLength(1);
    expect(result.at(-1)?.content).toContain("turn 99");
    expect(messages.at(-1)?.content).toBe("turn 99");
  }
});
