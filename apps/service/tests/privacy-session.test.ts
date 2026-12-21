import { describe, expect, it } from "vitest";
import samples from "../../../docs/superpowers/plans/2026-12-21-local-privacy.cases.json" with { type: "json" };
import { prepare, renderDraft, restoreDraft } from "../src/privacy/session.js";

describe("offline privacy decisions", () => {
  for (const sample of samples) it(sample.id, () => {
    const result = prepare({ ...sample, text: sample.input });
    expect(result.action).toBe(sample.action);
    if (sample.action === "block") {
      expect(result.safeText).toBeUndefined();
      return;
    }
    if (sample.action === "allow") expect(result.safeText).toBe(sample.input);
    for (const text of sample.hide) expect(result.safeText).not.toContain(text);
    for (const text of sample.keep) expect(result.safeText).toContain(text);
  });

  it("keeps references local to one preview, never restores a secret or accepts a forged one", () => {
    const input = { source: "chat", text: "联系人：陈小星\n收款人：陈小星\nAPI_KEY=synthetic-long-form" };
    const first = prepare(input);
    const second = prepare(input);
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

  it("blocks supplied provider keys even in plain prose and never returns a partial private key", () => {
    expect(prepare({ source: "chat", text: "Here is fake-value-1129" }, ["fake-value-1129"]).action).toBe("block");
    expect(prepare({ source: "chat", text: "-----BEGIN PRIVATE KEY-----\nabc" }).action).toBe("block");
  });
});

it("applies manual masks to every occurrence, never makes a manual choice restorable", () => {
  const preview = prepare({ source: "chat", text: "私有词 quartz-river 与 quartz-river", manualMasks: ["quartz-river"] });
  expect(preview.safeText).not.toContain("quartz-river");
  expect(preview.counts.MANUAL).toBe(2);
  expect(preview.values.size).toBe(0);
});

it("restores the original decimal only in a matching standalone amount field", () => {
  const preview = prepare({ source: "chat", text: "金额：¥1,230.40" });
  const [token] = preview.values.keys();
  const draft = "Amount: " + token + "\n金额：500.00\n姓名：" + token;
  expect(restoreDraft(preview, draft)).toBe("Amount: 1,230.40\n金额：500.00\n姓名：" + token);
});
