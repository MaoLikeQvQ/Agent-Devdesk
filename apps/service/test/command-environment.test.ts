import assert from "node:assert/strict";
import { delimiter, dirname } from "node:path";
import { test } from "node:test";
import { childEnvironment, commandPath } from "../src/workspace/command-environment.js";

test("worker and preview use absolute tool paths without inheriting desktop or Node startup flags", () => {
  const dir = dirname(process.execPath);
  const env = { PATH: ["", ".", "bin", dir, ""].join(delimiter), HOME: dir, AGENT_DEVDESK_TOKEN: "private",
    AGENT_DEVDESK_MANAGED: "1", NODE_OPTIONS: "--inspect" };
  const child = childEnvironment(env);
  assert.equal(child.PATH, dir);
  assert.equal(commandPath(env), dir);
  assert.equal(child.HOME, dir);
  for (const key of ["NODE_OPTIONS", "AGENT_DEVDESK_TOKEN", "AGENT_DEVDESK_MANAGED"]) assert.ok(!(key in child));
  assert.throws(() => childEnvironment({ PATH: "." }), { code: "SESSION_CHECK_PATH" });
});
