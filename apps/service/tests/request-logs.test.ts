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

it("previews the actual question and command output without changing or leaking the request body", () => {
  const logs = new RequestLogs(true);
  const content = "本会话任务进度（只读，以最新状态为准）\n" + "上下文".repeat(100) + "\n当前用户消息\n请运行测试";
  logs.start({ model: "demo", body: JSON.stringify({ messages: [{ role: "user", content }] }) });
  const [first] = logs.snapshot().entries;
  expect(first.preview).toBe("请运行测试");
  expect(JSON.parse(logs.detail(first.id)!.request).messages[0].content).toBe(content);
  const output = JSON.stringify({ command: "自定义命令", exitCode: 0, output: "测试通过\n", success: true });
  logs.start({ model: "demo", body: JSON.stringify({ input: [{ type: "function_call_output", output }] }) });
  expect(logs.snapshot().entries[0].preview).toBe("测试通过");
});

it("keeps shared UTF-8 history complete after its comparison entry expires", () => {
  const logs = new RequestLogs(true);
  const common = [{ role: "user", content: "共享文本😀".repeat(40000) }];
  const scope = { sessionId: "s" };
  logs.start({ model: "demo", scope, body: JSON.stringify({ messages: common }) });
  const body = JSON.stringify({ messages: [...common, { role: "user", content: "最后一行" }] });
  logs.start({ model: "demo", scope, body });
  const [second] = logs.snapshot().entries;
  expect(logs.detail(second.id)?.comparison?.skipped).toBe(1);
  for (let i = 0; i < 999; i++) logs.start({ model: "other", body: "test" });
  expect(logs.detail(second.id)?.comparison).toBeUndefined();
  expect(logs.detail(second.id)?.request).toBe(body);
});

it("only discounts a moved ephemeral cache marker, never edits to earlier content or missing parameters", () => {
  const marker = { type: "ephemeral" };
  const user = (text: string, cached: boolean) => ({
    role: "user", content: [{ type: "text", text, ...(cached && { cache_control: marker }) }],
  });
  function compare(first: string, cached: boolean, keepTools: boolean) {
    const logs = new RequestLogs(true);
    const settings = { model: "demo", scope: { sessionId: "main" } };
    logs.start({ ...settings, body: JSON.stringify({ messages: [user("说明", true)], tools: [] }) });
    const current = { messages: [user(first, false), user("继续", cached)], ...(keepTools && { tools: [] }) };
    logs.start({ ...settings, body: JSON.stringify(current) });
    const latest = logs.detail(logs.snapshot().entries[0].id)!;
    expect(JSON.parse(latest.request)).toEqual(current);
    return latest.comparison?.request;
  }
  expect(compare("说明", true, true)).toBe(JSON.stringify({ messages: [user("继续", true)] }));
  expect(compare("说明", false, true)).toBeUndefined();
  expect(compare("改写", true, true)).toBeUndefined();
  expect(compare("说明", true, false)).toBeUndefined();
});

it("hides unsafe structures but retains long requests and responses through the final character", () => {
  const logs = new RequestLogs(true);
  const finish = logs.start({ model: "demo", body: "[".repeat(80) + '"private"' + "]".repeat(80) })!;
  const long = "长文本".repeat(100000) + "末尾";
  finish({ response: long, failed: false, truncated: false });
  const [entry] = logs.snapshot().entries;
  expect(logs.detail(entry.id)?.request).toBe("[已隐藏]");
  expect(entry.responseTruncated).toBe(false);
  expect(logs.detail(entry.id)?.response).toBe(long);
  logs.start({ model: "demo", body: JSON.stringify({ input: [{ content: long }, { role: "user", content: "最后一问" }], password: "private" }) });
  const [latest] = logs.snapshot().entries;
  expect(latest.preview).toBe("最后一问");
  expect(latest.requestTruncated).toBe(false);
  expect(JSON.parse(logs.detail(latest.id)!.request)).toEqual({ input: [{ content: long }, { role: "user", content: "最后一问" }], password: "[已隐藏]" });
});

it.each(["input", "messages", "contents"])("compares only an exact earlier %s history in the same session and model", field => {
  const logs = new RequestLogs(true);
  const scope = { projectId: "p", sessionId: "s" };
  const original = [{ role: "user", content: "问题" }];
  const result = { type: "function_call_output", output: "检查完成", signature: "sensitive" };
  const body = (history: unknown[], temperature = 0) => JSON.stringify({ [field]: history, tools: [{ name: "read" }], temperature });
  const first = { scope, model: "demo", body: body(original) };
  logs.start(first);
  const [prior] = logs.snapshot().entries;
  for (const other of [{ scope: { ...scope, projectId: "other" } }, { scope: { ...scope, sessionId: "other" } },
    { model: "different" }, { scope: undefined }]) {
    logs.start({ ...first, ...other });
    expect(logs.detail(logs.snapshot().entries[0].id)?.comparison).toBeUndefined();
  }
  const next = { ...first, body: body([...original, result], 0.5) };
  logs.start(next);
  const [summary] = logs.snapshot().entries;
  expect(summary.preview).toBe("检查完成");
  expect(summary).not.toHaveProperty("comparison");
  const current = logs.detail(summary.id)!;
  expect(current.comparison).toMatchObject({ previousId: prior.id, skipped: 1 });
  expect(JSON.parse(current.comparison!.request)).toEqual({ [field]: [{ ...result, signature: "[已隐藏]" }], temperature: 0.5 });
  expect(JSON.parse(current.request)[field]).toHaveLength(2);
  expect(JSON.stringify(current)).not.toContain("sensitive");
  logs.start(next);
  expect(logs.detail(logs.snapshot().entries[0].id)?.comparison?.request).toBe("{}");
  logs.start({ ...first, body: body([{ role: "user", content: "新上下文" }]) });
  expect(logs.detail(logs.snapshot().entries[0].id)?.comparison).toBeUndefined();
  logs.configure(false);
  logs.configure(true);
  logs.start(next);
  expect(logs.detail(logs.snapshot().entries[0].id)?.comparison).toBeUndefined();
});
