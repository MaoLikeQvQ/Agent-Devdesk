import { expect, it } from "vitest";
import { protectModelPayload } from "../src/privacy/credentials.js";

it("removes credentials in SDK history, returned tools and extra system prompts without mutating originals", () => {
  const payload = Object.freeze({
    model: "model", messages: [
      { role: "user", content: "API_TOKEN=fixture-private-1" },
      { role: "tool", content: [{ type: "text", text: "Authorization: Bearer fixture-private-2" }] },
      { role: "assistant", tool_calls: [{ function: { arguments: JSON.stringify({ password: "fixture-private-3", count: 10 }) } }] },
    ],
    instructions: "provider says fixture-private-4", system: "SECRET_KEY=fixture-private-5",
  });
  const result = protectModelPayload(payload, "fixture-private-4");
  expect(JSON.stringify(result)).not.toContain("fixture-private");
  expect(JSON.stringify(payload)).toContain("fixture-private");
  expect(JSON.stringify(result)).toContain("API_TOKEN=");
  expect(result).toHaveProperty("model", "model");
  expect(protectModelPayload({ input: [{ type: "function_call_output", output: "Token: example-secret" }] }))
    .not.toEqual({ input: [{ type: "function_call_output", output: "Token: example-secret" }] });
});

it("redacts whole private keys and still checks credentials around them", () => {
  const content = "前文\n-----BEGIN RSA PRIVATE KEY-----\r\nfixture-body\r\n-----END RSA PRIVATE KEY-----" +
    "\nAPI_TOKEN=fixture-other\n-----BEGIN PRIVATE KEY-----fixture-key-----END PRIVATE KEY-----\n后文";
  const payload = { messages: [{ role: "tool", content }] };
  const safe = protectModelPayload(payload);
  expect(safe.messages[0].content).toBe("前文\n[已隐藏]\nAPI_TOKEN=[已隐藏]\n[已隐藏]\n后文");
  expect(protectModelPayload(safe)).toEqual(safe);
  expect(payload.messages[0].content).toBe(content);
});

it.each([
  'protectModelPayload({ content: "-----BEGIN PRIVATE KEY-----\\nraw" })',
  "fixture-tail\n-----END PRIVATE KEY-----",
  "-----BEGIN RSA PRIVATE KEY-----fixture-body-----END EC PRIVATE KEY-----",
  'password="fixture-secret\ncontinued',
  "client_secret: |\n  fixture-secret",
])("isolates ambiguous tool output and keeps the request usable: %s", output => {
  const input = [{ type: "function_call_output", call_id: "call-1", output }];
  const safe = protectModelPayload({ input, instructions: "继续执行" });
  expect(safe).toEqual({ input: [{ ...input[0], output: "[已隐藏]" }], instructions: "继续执行" });
});

it("retains harmless code", () => {
  const ok = { messages: [{ role: "user", content: "const secret = process.env.API_KEY;\nconst tokenCount = 100" }] };
  expect(protectModelPayload(ok)).toEqual(ok);
});

it("covers English, terminal flags and structured tool input while preserving the tool schema", () => {
  const payload = {
    messages: [{ role: "user", content: "My API key is syntheticOnly\nMy password is syntheticOnly" },
      { role: "user", content: "data:image/png;base64,XYZ\nAPI_TOKEN=syntheticOnly" },
      { role: "user", content: "cli --password 'syntheticOnly'\ncli --user name:syntheticOnly\ncli --password=syntheticOnly" },
      { role: "assistant", content: [{ type: "tool_use", input: {
        token: "syntheticOnly", secret: "syntheticOnly", API_TOKEN: "syntheticOnly", db_password: "syntheticOnly",
        data: "github_pat_syntheticOnly12", password: 44332211, credentials: { token: { value: "syntheticOnly" } },
      } }] }],
    tools: [{ name: "test", input_schema: { properties: { token: { type: "string" } } } }],
  };
  const output = protectModelPayload(payload);
  expect(output.tools).toEqual(payload.tools);
  expect(JSON.stringify(output.messages)).not.toContain("44332211");
  expect(JSON.stringify(output.messages)).not.toContain("syntheticOnly");
});

it("hides the middle of a key split across tool result blocks and preserves the tool protocol", () => {
  const content = ["-----BEGIN PRIVATE KEY-----", "fixture-body", "-----END PRIVATE KEY-----"]
    .map(text => ({ type: "text", text }));
  const payload = { messages: [
    { role: "user", content: "继续" },
    { role: "tool", tool_call_id: "one", content },
  ], input: [{ type: "function_call", arguments: '{"key":"-----BEGIN PRIVATE KEY-----"}' }] };
  const safe = protectModelPayload(payload);
  expect(safe.messages[0].content).toBe("继续");
  expect(safe.messages[1].tool_call_id).toBe("one");
  expect(JSON.stringify(safe)).not.toMatch(/PRIVATE KEY|fixture-body/);
  expect(JSON.parse(safe.input[0].arguments)).toEqual({ redacted: "[已隐藏]" });
});

it.each(["echo API_TOKEN=local-secret", "runner --password local-secret", "curl -H 'Authorization: Bearer local-secret'"])(
  "preserves the tool-call protocol when filtering shell arguments: %s", command => {
    const args = JSON.stringify({ command });
    const call = { id: "call", function: { name: "session_check", arguments: args } };
    const input = { messages: [{ role: "assistant", tool_calls: [call] }] };
    const safe = protectModelPayload(input).messages[0].tool_calls[0];
    expect(safe.id).toBe("call");
    expect(JSON.parse(safe.function.arguments)).toBeDefined();
    expect(safe.function.arguments).not.toContain("local-secret");
    expect(call.function.arguments).toBe(args);
  },
);
