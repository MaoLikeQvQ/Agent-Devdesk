import { expect, test } from "vitest";
import samples from "../../../docs/superpowers/plans/2026-12-21-local-privacy.cases.json" with { type: "json" };
import { scanRules } from "../src/privacy/rules.js";

function values(text: string, source = "chat") {
  return scanRules({ text, source }).map(({ start, end, kind, action }) => ({
    value: text.slice(start, end), kind, action,
  }));
}

for (const sample of samples.filter(sample => !["zh-person", "en-person", "mixed-offset"].includes(sample.id))) {
  test("privacy rule " + sample.id, () => {
    const findings = scanRules({ source: sample.source, text: sample.input, localOnlyTerms: sample.localOnlyTerms });
    if (sample.action === "block") {
      expect(findings.some(f => f.action === "block")).toBe(true);
      return;
    }
    expect(findings.some(f => f.action === "block")).toBe(false);
    const covered = findings.map(f => sample.input.slice(f.start, f.end));
    for (const word of sample.hide) expect(covered.some(field => field.includes(word)), word).toBe(true);
    for (const word of sample.keep) expect(covered.some(field => field.includes(word)), word).toBe(false);
    if (sample.action === "allow") expect(findings).toEqual([]);
  });
}

test("unknown env values and comments are withheld including in pasted configuration", () => {
  for (const source of ["env", "chat"]) {
    const found = values("export CUSTOM_NAME='a b'\nAPP_PORT=8080\nLOG_LEVEL=info\nCUSTOM_USER=something # no-log", source);
    expect(found.filter(item => item.action === "drop").map(item => item.value).join(" ")).toContain("a b");
    expect(found.filter(item => item.action === "drop").map(item => item.value).join(" ")).toContain("no-log");
    expect(found.map(item => item.value)).not.toContain("8080");
    expect(found.map(item => item.value)).not.toContain("info");
  }
});

test("unknown env syntax, multiline or broken credentials and encoded private keys fail closed", () => {
  for (const text of ["A='one\ntwo'", "unknown syntax", "LOG_LEVEL=debug\nother", "KEY=abc\\\nmore"]) {
    expect(values(text, "env").some(item => item.action === "block")).toBe(true);
  }
  for (const text of ['{"password":"unclosed}', 'client_secret: |\n  line1\n  line2', "-----BEGIN OPENSSH PRIVATE KEY-----"]) {
    expect(values(text).some(item => item.action === "block"), text).toBe(true);
  }
});

test("full credential values include quotes, escaped delimiters, log tokens and URI userinfo", () => {
  for (const [text, value] of [
    ["My API key is pretend-abcdef99", "pretend-abcdef99"],
    ["db_password: ordinary secret phrase", "ordinary secret phrase"],
    ["user token = pasted-credential", "pasted-credential"],
    ["apiKey: process.env.API_KEY ?? 'fallback-value'", "fallback-value"],
    ["npm config set //registry.example/:_authToken=fixture-npm", "fixture-npm"],
    ["请参考：密码为 a;db+_fl", "a;db+_fl"],
    ['{"a":{"refreshToken":"prefix\\"abc, def"}}', 'prefix\\"abc, def'],
    ["db_password: 'inside quotes'", "inside quotes"],
    ["X-API-Key: a.b=c+1/xyz", "a.b=c+1/xyz"],
    ["https://user%40local:pass%21word@db.example/name", "user%40local:pass%21word"],
    ["https://example.com?access_token=a%2Fb%3D&v=1", "a%2Fb%3D"],
    ["密码是 abc", "abc"],
    ["Bearer abc123", "abc123"],
    ["Token: sk-abcdefghij1234", "sk-abcdefghij1234"],
    ["git push failed: github_pat_abcd0123EFGH4567", "github_pat_abcd0123EFGH4567"],
  ]) {
    expect(values(text).some(item => item.action === "drop" && item.value.includes(value)), text).toBe(true);
  }
});

test("protects structured contact and financial data with UTF-16 offsets", () => {
  const text = "📎 Email: a.z+1@example.com\n姓名：王小雨\nAddress: 42 Example Street, Seattle\n工资：￥12,345.00 元\n银行账号：0123 4567 8901\n手机：13800000000";
  const found = values(text);
  for (const [kind, value] of [
    ["EMAIL", "a.z+1@example.com"], ["PERSON", "王小雨"], ["ADDRESS", "42 Example Street, Seattle"],
    ["AMOUNT", "12,345.00"], ["ACCOUNT", "0123 4567 8901"], ["PHONE", "13800000000"],
  ]) expect(found).toContainEqual({ kind, value, action: "mask" });
});

test("ordinary source code and business thresholds have no secret value to mask", () => {
  for (const input of [
    "const apiKey = process.env.API_KEY;",
    "type Config = { token: string; apiKey: string }",
    "const c = { apiKey: process.env.API_KEY, token: process.env.TOKEN };",
    "const result = await countTokens();",
    "const tokenCount = 2048; const passwordHash = makeHash(input);",
    "授权 token 额度是 8192。订单满 100 减 10。",
    "GET https://api.example.com/items?v=1",
    "if (token === findKey()) return;",
    "学习预算以 Token 计，使用中文回答",
  ]) expect(values(input), input).toEqual([]);
});

test("rechecking a redacted header or structured credential does not authorize further content", () => {
  for (const text of [
    "API_KEY=[已隐藏]",
    'Authorization: [已隐藏]',
    '{"nested":{"clientSecret":"[已隐藏]"}}',
    "cookie=[已隐藏]",
  ]) expect(values(text)).toEqual([]);
  for (const text of [
    "Authorization: [已隐藏] extraSensitiveValue",
    "token=[已隐藏]extraSensitiveValue",
    '{"clientSecret":"[已隐藏]-extraSensitiveValue"}',
  ]) expect(values(text).some(item => item.action === "block" || item.value.includes("extraSensitiveValue"))).toBe(true);
});

test("protects identifiers in structured billing records and quoted headers", () => {
  const text = '{"full_name":"Anna Smith","bank_account":"12345678","account":"98765432","tax_id":"XX88442","salary":"USD 2,345.89"}';
  const fields = values(text, "attachment").map(f => f.value);
  expect(fields).toEqual(expect.arrayContaining(["Anna Smith", "12345678", "98765432", "XX88442", "2,345.89"]));
});

test("ambiguous credential boundaries are refused, including encoded assignments", () => {
  for (const text of [
    JSON.stringify({ payload: JSON.stringify({ apiKey: "test-value" }) }),
    "redirect=https%3A%2F%2Ftest.invalid%3Faccess_token%3Dexample-value",
    'password = "test-a" + "test-b"',
  ]) expect(values(text).some(item => item.action === "block"), text).toBe(true);
});

test("drops command flags and rejects ambiguous multiline credentials", () => {
  for (const text of ["cli --password 'synthetic value'", "cli --user name:synthetic", "cli --password=synthetic"]) {
    expect(values(text).some(item => item.action === "drop" && item.value.includes("synthetic"))).toBe(true);
  }
  expect(values("cli --token 'synthetic\nline'").some(item => item.action === "block")).toBe(true);
});
