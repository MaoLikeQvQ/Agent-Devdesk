import { afterAll, expect, it } from "vitest";
import { detectEntities } from "../src/privacy/entities.js";
import { NerWorker } from "../src/privacy/ner-worker.js";

const worker = new NerWorker();
afterAll(() => worker.close());

async function hits(text: string) {
  return (await detectEntities(worker, text)).map(hit => [hit.kind, text.slice(hit.start, hit.end)]);
}

it("keeps UTF-16 boundaries across emoji, mixed languages, and repeated names", async () => {
  const text = "📎张晓岚请联系 Alice Walker，再请张晓岚签字。";
  expect(await hits(text)).toEqual([["PERSON", "张晓岚"], ["PERSON", "Alice Walker"], ["PERSON", "张晓岚"]]);
});

it("protects names and organizations in prose without labeled fields", async () => {
  expect(await hits("请安排林小宁下周出差。")).toEqual([["PERSON", "林小宁"]]);
  expect(await hits("Please ask Eleanor Finch to review the proposal.")).toEqual([["PERSON", "Eleanor Finch"]]);
  expect(await hits("成都示例科技有限公司与 Northbay Example Ltd 签约。")).toEqual([
    ["ORG", "成都示例科技有限公司"], ["ORG", "Northbay Example Ltd"],
  ]);
});

it("keeps programming references and amounts, including English title case", async () => {
  expect(await hits("订单满 100 元减 10 元。const key = process.env.API_KEY; 服务器返回 Bad Request")).toEqual([]);
  expect(await hits("Open Source / TypeScript / New Project / HTTP Status")).toEqual([]);
});

it("preserves entity boundaries across long records", async () => {
  const prefix = "记录：".repeat(500);
  expect(await hits(prefix + "李明负责跟进。")).toEqual([["PERSON", "李明"]]);
  expect(await hits("Reference; ".repeat(4096) + "Please call Mary Porter.")).toEqual([["PERSON", "Mary Porter"]]);
});

it("protects unlabeled street numbers and avoids swallowing the surrounding request", async () => {
  expect(await hits("寄到成都市清风路38号，另寄 12 Sunset Avenue。")).toEqual([
    ["ADDRESS", "成都市清风路38号"], ["ADDRESS", "12 Sunset Avenue"],
  ]);
});

it("routes simultaneous previews to the installed models without crossing replies", async () => {
  const [zh, en] = await Promise.all([
    detectEntities(worker, "请联系张三。"),
    detectEntities(worker, "Please ask Eleanor Finch to review the proposal."),
  ]);
  expect(zh).toEqual([expect.objectContaining({ start: 3, end: 5, detector: "zh_core_web_sm@3.8.0" })]);
  expect(en).toEqual([expect.objectContaining({ start: 11, end: 24, detector: "en_core_web_sm@3.8.0" })]);
});

it("discards an interrupted worker before starting a new preview", async () => {
  const isolated = new NerWorker();
  try {
    const controller = new AbortController();
    const request = detectEntities(isolated, "请联系张三。", controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(request).rejects.toThrow();
    const hits = await detectEntities(isolated, "Please ask Eleanor Finch to review the proposal.");
    expect(hits.map(hit => hit.detector)).toEqual(["en_core_web_sm@3.8.0"]);
  } finally {
    isolated.close();
  }
});
