import { describe, it, expect } from "vitest";
import {
  goalSchema,
  normalizeTagList,
  normalizeTagName,
  tagIdentity,
  tagNameProblem,
  tagListSchema,
} from "@agent-devdesk/contracts/engine/contracts.js";
describe("task tag contracts", () => {
  it("normalizes whitespace, Unicode form and case while keeping first spelling and order", () => {
    const goal = goalSchema.parse({
      title: "目标",
      goal: "完成",
      criteria: ["通过"],
      tags: [" 聊天 ", "UX", "ux", "é", "é", "  修复"],
    });
    expect(normalizeTagList(goal.tags ?? [])).toEqual([
      "聊天",
      "UX",
      "é",
      "修复",
    ]);
    expect(normalizeTagName("  UX  ")).toBe("UX");
    expect(tagIdentity("  UX ")).toBe("ux");
    expect(normalizeTagList(["修复", "修复计划", "修复"])).toEqual([
      "修复",
      "修复计划",
    ]);
  });

  it("keeps an omitted tag list distinct from an explicit empty list", () => {
    expect(
      goalSchema.parse({ title: "目标", goal: "完成", criteria: ["通过"] }).tags,
    ).toBeUndefined();
    expect(
      goalSchema.parse({
        title: "目标",
        goal: "完成",
        criteria: ["通过"],
        tags: [],
      }).tags,
    ).toEqual([]);
  });

  it("accepts the count and Unicode character boundaries", () => {
    expect(
      tagListSchema.safeParse(
        Array.from({ length: 10 }, (_, index) => `标签${index}`),
      ).success,
    ).toBe(true);
    expect(tagListSchema.safeParse(["😀".repeat(40)]).success).toBe(true);
    expect(tagListSchema.safeParse(["😀".repeat(41)]).success).toBe(false);
    expect(tagNameProblem("   ")).toBe("标签名称不能为空");
    expect(tagNameProblem("a\u0000b")).toBe("标签名称包含控制字符");
  });

  it("rejects an invalid set atomically instead of partially trimming it", () => {
    for (const tags of [
      ["valid", "   "],
      ["valid", "bad\u0007name"],
      ["valid", 3],
      ["valid", "x".repeat(41)],
      Array.from({ length: 11 }, (_, index) => `t${index}`),
    ]) {
      const result = goalSchema.safeParse({
        title: "目标",
        goal: "完成",
        criteria: ["通过"],
        tags,
      });
      expect(result.success).toBe(false);
    }
  });
});
