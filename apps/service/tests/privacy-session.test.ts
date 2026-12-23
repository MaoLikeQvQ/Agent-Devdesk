import { afterAll, describe, expect, it } from "vitest";
import samples from "../../../docs/superpowers/plans/2026-12-21-local-privacy.cases.json" with { type: "json" };
import { prepare, renderDraft, restoreDraft } from "../src/privacy/session.js";
import { NerWorker } from "../src/privacy/ner-worker.js";

const worker = new NerWorker();
afterAll(() => worker.close());

describe("offline privacy decisions", () => {
  for (const sample of samples) it(sample.id, async () => {
    const result = await prepare(worker, { ...sample, text: sample.input });
    expect(result.action).toBe(sample.action);
    if (sample.action === "block") {
      expect(result.safeText).toBeUndefined();
      return;
    }
    if (sample.action === "allow") expect(result.safeText).toBe(sample.input);
    for (const text of sample.hide) expect(result.safeText).not.toContain(text);
    for (const text of sample.keep) expect(result.safeText).toContain(text);
  });

  it("keeps references local to one preview, never restores a secret or accepts a forged one", async () => {
    const input = { source: "chat", text: "联系人：陈小星\n收款人：陈小星\nAPI_KEY=synthetic-long-form" };
    const first = await prepare(worker, input);
    const second = await prepare(worker, input);
    expect(first.safeText).not.toEqual(second.safeText);
    expect(first.values.size).toBe(1);
    const [reference] = first.values.keys();
    expect(first.safeText?.split(reference)).toHaveLength(3);
    const field = "收款人：" + reference;
    expect(renderDraft(first, field, [])).toEqual({ text: field, canRestore: true });
    expect(restoreDraft(first, field)).toBe("收款人：陈小星");
    for (const unsafe of ["https://example.test/" + reference, "echo " + reference, "金额：" + reference, field + " | more"]) {
      expect(renderDraft(first, unsafe, []).canRestore).toBe(false);
      expect(restoreDraft(first, unsafe)).toBe(unsafe);
    }
    expect(() => renderDraft(second, reference, [])).toThrow();
    expect(restoreDraft(first, first.safeText!)).not.toContain("synthetic-long-form");
  });

  it("blocks supplied provider keys even in plain prose and never returns a partial private key", async () => {
    expect((await prepare(worker, { source: "chat", text: "Here is fake-value-1129" }, ["fake-value-1129"])).action).toBe("block");
    expect((await prepare(worker, { source: "chat", text: "-----BEGIN PRIVATE KEY-----\nabc" })).action).toBe("block");
  });
});

it("applies manual masks to every occurrence, never makes a manual choice restorable", async () => {
  const preview = await prepare(worker, { source: "chat", text: "私有词 quartz-river 与 quartz-river", manualMasks: ["quartz-river"] });
  expect(preview.safeText).not.toContain("quartz-river");
  expect(preview.counts.MANUAL).toBe(2);
  expect(preview.values.size).toBe(0);
});

it("restores the original decimal only in a matching standalone amount field", async () => {
  const preview = await prepare(worker, { source: "chat", text: "金额：¥1,230.40" });
  const [token] = preview.values.keys();
  const draft = "Amount: " + token + "\n金额：500.00\n姓名：" + token;
  expect(restoreDraft(preview, draft)).toBe("Amount: 1,230.40\n金额：500.00\n姓名：" + token);
});

it("never issues a rules-only copy when entity detection is unavailable", async () => {
  const unavailable = new NerWorker();
  unavailable.close();
  const result = await prepare(unavailable, { source: "chat", text: "请联系张三，邮箱 test@example.com" });
  expect(result).toMatchObject({ action: "block", reasonCode: "DETECTION_FAILED" });
  expect(result.safeText).toBeUndefined();
  expect(result.values.size).toBe(0);
});
