import { expect, it, vi } from "vitest";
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

it("retains harmless code and rejects raw private keys before any send", () => {
  const send = vi.fn();
  expect(() => send(protectModelPayload({ messages: [{ content: "-----BEGIN PRIVATE KEY-----\nraw" }] }))).toThrow();
  expect(send).not.toHaveBeenCalled();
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
