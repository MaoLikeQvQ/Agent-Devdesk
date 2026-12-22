import { expect, it } from "vitest";
import { RequestLogs } from "../src/privacy/request-logs.js";

it("keeps the latest 1000 attempts only while enabled, with details fetched separately", () => {
  const logs = new RequestLogs();
  const input = { model: "demo", body: "body" };
  expect(logs.start(input)).toBeUndefined();
  logs.configure(true);
  logs.start(input);
  const first = logs.snapshot().entries[0];
  for (let i = 1; i <= 1000; i++) logs.start({ ...input, body: String(i) });
  const entries = logs.snapshot().entries;
  expect(entries).toHaveLength(1000);
  expect(entries[0]).not.toHaveProperty("request");
  expect(logs.detail(first.id)).toBeUndefined();
  expect(logs.detail(entries[0].id)?.request).toBe("1000");
  expect(logs.detail(entries[999].id)?.request).toBe("1");
  expect(logs.snapshot(true)).toEqual({ enabled: true, entries: [] });
  const finish = logs.start(input)!;
  logs.configure(false);
  logs.configure(true);
  finish({ response: "late", failed: false, truncated: false });
  expect(logs.snapshot().entries).toEqual([]);
});

it("filters both directions before exposing previews, omits binary data and reports additional masking", () => {
  const logs = new RequestLogs(true);
  const finish = logs.start({ model: "demo", apiKey: "fixture-key", body: JSON.stringify({
    messages: [{ content: "fixture-key" }, { content: "API_TOKEN=fixture-token" }],
    image_url: "data:image/png;base64,QUJD", signature: "fixture-signature",
  }) })!;
  finish({ response: "password=fixture-value", status: 200, failed: false, truncated: false });
  const [entry] = logs.snapshot().entries;
  expect(entry.requestFiltered).toBe(true);
  expect(entry.preview).not.toContain("fixture");
  const detail = logs.detail(entry.id)!;
  expect(JSON.stringify(detail)).not.toMatch(/fixture|QUJD/);
  expect(detail.response).toContain("[已隐藏]");
});

it("never exposes unparseable deep structures or silently clips a long preview", () => {
  const logs = new RequestLogs(true);
  const finish = logs.start({ model: "demo", body: "[".repeat(80) + '"private"' + "]".repeat(80) })!;
  finish({ response: "x".repeat(270000), failed: false, truncated: false });
  const [entry] = logs.snapshot().entries;
  expect(logs.detail(entry.id)?.request).toBe("[已隐藏]");
  expect(entry.responseTruncated).toBe(true);
});
