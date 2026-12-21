import { expect, it } from "vitest";
import { detectEntities } from "../src/privacy/entities.js";

function hits(text: string) {
  return detectEntities(text).map(hit => [hit.kind, text.slice(hit.start, hit.end)]);
}

it("keeps UTF-16 boundaries across emoji, mixed languages, and repeated names", () => {
  const text = "📎张晓岚请联系 Alice Walker，再请张晓岚签字。";
  expect(hits(text)).toEqual([["PERSON", "张晓岚"], ["PERSON", "Alice Walker"], ["PERSON", "张晓岚"]]);
});

it("protects names and organizations in prose without labeled fields", () => {
  expect(hits("请安排林小宁下周出差。")).toEqual([["PERSON", "林小宁"]]);
  expect(hits("Please ask Eleanor Finch to review the proposal.")).toEqual([["PERSON", "Eleanor Finch"]]);
  expect(hits("成都示例科技有限公司与 Northbay Example Ltd 签约。")).toEqual([
    ["ORG", "成都示例科技有限公司"], ["ORG", "Northbay Example Ltd"],
  ]);
});

it("keeps programming references and amounts, including English title case", () => {
  expect(hits("订单满 100 元减 10 元。const key = process.env.API_KEY; 服务器返回 Bad Request")).toEqual([]);
  expect(hits("Open Source / TypeScript / New Project / HTTP Status")).toEqual([]);
});

it("preserves entity boundaries across long records", () => {
  const prefix = "记录：".repeat(500);
  expect(hits(prefix + "李明负责跟进。")).toEqual([["PERSON", "李明"]]);
  expect(hits("Reference; ".repeat(4096) + "Please call Mary Porter.")).toEqual([["PERSON", "Mary Porter"]]);
});

it("protects unlabeled street numbers and avoids swallowing the surrounding request", () => {
  expect(hits("寄到成都市清风路38号，另寄 12 Sunset Avenue。")).toEqual([
    ["ADDRESS", "成都市清风路38号"], ["ADDRESS", "12 Sunset Avenue"],
  ]);
});
