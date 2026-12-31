import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { verificationPreflight } from "../src/workflow/verification-command.js";
import { verificationPath } from "../src/workflow/verification-preflight.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "verification-preflight-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, signal: new AbortController().signal };
}

test("preflight checks executable permission without running commands or exposing arguments", { skip: process.platform === "win32" }, t => {
  const { root, signal } = fixture(t);
  const task = { testCommand: "pnpm test --token=PRIVATE" };
  const env = { PATH: [".", root].join(delimiter) };
  const file = join(root, "pnpm");
  writeFileSync(file, "#!/bin/sh\ntouch " + join(root, "ran"), { mode: 0o644 });
  const issues = verificationPreflight(task, root, signal, env);
  assert.equal(issues[0].code, "PNPM_NOT_FOUND");
  assert.equal(issues[0].blocking, true);
  assert.doesNotMatch(JSON.stringify(issues), /PRIVATE/);
  chmodSync(file, 0o755);
  assert.deepEqual(verificationPreflight(task, root, signal, env), []);
  assert.equal(existsSync(join(root, "ran")), false);
  assert.equal(verificationPreflight(task, root, signal, { PATH: "." })[0].code, "SESSION_CHECK_PATH");
  assert.throws(() => verificationPreflight(task, root, AbortSignal.abort(), env), /aborted/);
});

test("a lockfile without local dependencies is advisory, shell fallbacks are not interpreted", t => {
  const { root, signal } = fixture(t);
  const env = { PATH: root };
  writeFileSync(join(root, "pnpm"), "", { mode: 0o755 });
  writeFileSync(join(root, "pnpm-lock.yaml"), "");
  writeFileSync(join(root, "package.json"), "{}");
  const config = { testCommand: "pnpm test" };
  const issues = verificationPreflight(config, root, signal, env);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].code, "CHECK_DEPENDENCIES");
  assert.equal(issues[0].blocking, false);
  mkdirSync(join(root, "node_modules"));
  assert.deepEqual(verificationPreflight(config, root, signal, env), []);
  assert.deepEqual(verificationPreflight({ testCommand: "npm test || echo ok" }, root, signal, env), []);
});

test("invalid browser steps are diagnosed before preview, preserving overrides and CLI-only tasks", t => {
  const { root, signal } = fixture(t);
  const valid = { kind: "visible" as const, selector: "main" };
  for (const step of [{ kind: "goto", value: "https://outside.example" }, { kind: "click" },
    { kind: "fill", selector: "input" }, { kind: "text", selector: "p", value: " " }] as const) {
    const config = { previewCommand: "custom", browserSteps: [valid, step] };
    const [issue] = verificationPreflight(config, root, signal);
    assert.equal(issue.code, "PREVIEW_STEP_INVALID");
    assert.match(issue.message, /第 2 步/);
    assert.equal(issue.kind, "browser");
    assert.deepEqual(verificationPreflight({ ...config, verification: "non_application" }, root, signal), []);
  }
  assert.deepEqual(verificationPreflight({ previewCommand: "custom", browserSteps: [
    { kind: "goto", value: "/index" }, { kind: "fill", selector: "input", value: "" }, valid,
  ] }, root, signal), []);
});

test("managed desktop rediscovers a new pnpm bin without changing the environment", { skip: process.platform !== "darwin" }, t => {
  const { root, signal } = fixture(t);
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "pnpm"), "", { mode: 0o755 });
  const env = { PATH: root, AGENT_DEVDESK_MANAGED: "1", PNPM_HOME: bin };
  assert.equal(verificationPath(env), root + delimiter + bin);
  assert.equal(verificationPath({ ...env, AGENT_DEVDESK_MANAGED: "0" }), root);
  assert.deepEqual(verificationPreflight({ testCommand: "pnpm test" }, root, signal, env), []);
  assert.equal(env.PATH, root);
});

test("preflight checks literal entries without executing wrappers or inferring shell fallbacks", t => {
  const { root, signal } = fixture(t);
  const inspect = (testCommand: string) => verificationPreflight({ testCommand }, root, signal);
  mkdirSync(join(root, "scripts"));
  const manifest = join(root, "package.json");
  writeFileSync(manifest, "{}");
  assert.ok(inspect("node scripts/check-release.mjs").some(i => i.code === "CHECK_ENTRY_MISSING" && i.blocking));
  assert.ok(inspect("pnpm run test:update-release").some(i => i.code === "CHECK_ENTRY_MISSING" && i.blocking));
  assert.deepEqual(inspect("node scripts/check-release.mjs || echo fallback"), []);
  writeFileSync(join(root, "scripts/check-release.mjs"), [
    "throw Error('never execute')",
    "run('pnpm', ['test'])",
    "run('pnpm', ['test:update-release'])",
    "run('node', ['scripts/smoke.mjs'])",
  ].join("\n"));
  const entries = () => inspect("node scripts/check-release.mjs").find(i => i.code === "CHECK_STEP_MISSING");
  assert.equal(entries()?.blocking, false);
  assert.match(entries()!.message, /test:update-release.*smoke.mjs/);
  writeFileSync(manifest, JSON.stringify({ scripts: { "test:update-release": "node --test scripts/update.test.mjs" } }));
  assert.match(entries()!.message, /update.test.mjs/);
  for (const file of ["update.test.mjs", "smoke.mjs"]) writeFileSync(join(root, "scripts", file), "");
  assert.equal(entries(), undefined);
});
