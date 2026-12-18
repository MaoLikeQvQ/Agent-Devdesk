import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { inspectClients } from "../src/compute/clients.js";
import { localEnvironment, type ProbeEnvironment } from "../src/compute/compute-client-process.js";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "devdesk-probe-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env: ProbeEnvironment = { home, applications: [home], bins: [home], timeout: 5_000 };
  const install = (name: string, version: string, source: string) => {
    writeFileSync(join(home, name), `#!${process.execPath}
      if (process.cwd() !== "/" || process.env.PATH.split(":")[0] !== process.env.HOME ||
          process.env.NODE_OPTIONS || process.env.AGENT_DEVDESK_TOKEN) process.exit(2);
      const args = process.argv.slice(2).join(" ");
      if (args === "--version") { console.log(${JSON.stringify(version)}); process.exit(0); }
      console.error("secret diagnostic text");
      ${source}
    `, { mode: 0o700 });
  };
  return { env, install, run: (signal = new AbortController().signal) => inspectClients(signal, env) };
}

test("Codex reads paged public models and grouped quota without exporting account fields", async t => {
  const { install, run } = fixture(t);
  install("codex", "codex-cli 0.174.0", `
    if (args !== "app-server --listen stdio://") process.exit(1);
    const line = require("node:readline").createInterface({input:process.stdin});
    const reply = value => console.log(JSON.stringify(value));
    line.on("line", data => {
      const { id, method, params } = JSON.parse(data);
      if (method === "initialize") return reply({ id, result: {} });
      if (method === "initialized") return reply({ method: "notice", params: "secret" });
      if (method === "account/read" && params.refreshToken === false)
        return reply({ id, result: { account: { type: "chatgpt", email: "secret" } } });
      if (method === "account/rateLimits/read") return reply({ id, result: {
        rateLimitsByLimitId: { codex: {
          primary: { usedPercent: 21, windowDurationMins:300, resetsAt: 1738425600 },
          secondary: { usedPercent:100, windowDurationMins:10080 }
        }},
        rateLimits: { primary:{usedPercent:21} }
      } });
      if (method === "model/list" && params.includeHidden === false)
        return reply({ id, result: params.cursor
          ? {data:[{model:"gpt-two"},{model:"gpt-one"}]}
          : {data:[{model:"gpt-one"},{id:"secret"}],nextCursor:"page2"} });
      process.exit(2);
    });
  `);
  const result = await run();
  assert.deepEqual(result[0], {
    id: "codex", installed: true, status: "ready", version: "0.174.0", models: ["gpt-one", "gpt-two"],
    quotas: [
      { label:"codex · 5h", remainingPercent:79, resetAt:new Date(1738425600000).toISOString() },
      { label:"codex · 168h", remainingPercent:0, resetAt:null },
    ],
  });
  assert.doesNotMatch(JSON.stringify(result), /secret/);
});

test("unsupported quota is unknown and CLI errors, keys, and session fields stay private", async t => {
  const { install, run } = fixture(t);
  install("codex", "codex-cli 0.174.0", `
    require("node:readline").createInterface({input:process.stdin}).on("line", data => {
      const {id, method} = JSON.parse(data);
      if (method === "account/rateLimits/read")
        return console.log(JSON.stringify({id, error:{code:-32600, message:"secret"}}));
      if (id) console.log(JSON.stringify({id, result:{account:{type:"apiKey"},data:[{model:"gpt-test"}]}}));
    });
  `);
  install("claude", "2.1.335 (Claude Code)", `
    if (args === "auth status --json") console.log(JSON.stringify({loggedIn:false, email:"secret"}));
    process.exitCode = 1;
  `);
  install("agy", "v1.5.22", `
    if (args === "models") console.log("gemini-pro");
    if (args === "usage --json") console.log(JSON.stringify({
      response:"secret", quotas:[
        {model_group:"Gemini", remaining_percent:63, resets_at:"2026-12-01T02:00:00Z"},
        {group:"Claude", remaining:18},
      ]
    }));
  `);
  const result = await run();
  assert.equal(result[0].status, "ready");
  assert.deepEqual(result[0].quotas, []);
  assert.equal(result[1].status, "signedOut");
  assert.deepEqual(result[1].quotas, []);
  assert.deepEqual(result[2].models, ["gemini-pro"]);
  assert.equal(result[2].quotas[0].remainingPercent, 63);
  assert.equal(result[2].quotas[0].resetAt, "2026-12-01T02:00:00.000Z");
  assert.equal(result[2].quotas[1].remaining, 18);
  assert.equal(result[2].quotas[1].remainingPercent, null);
  assert.doesNotMatch(JSON.stringify(result), /secret|email|apiKey/);
});

test("desktop-only app and broken agy link do not imply an available CLI or quota", async t => {
  const { env, run } = fixture(t);
  const bundle = join(env.home, "Antigravity.app", "Contents");
  mkdirSync(bundle, { recursive: true });
  writeFileSync(join(bundle, "Info.plist"), "<key>CFBundleShortVersionString</key><string>2.41.1</string>");
  symlinkSync(join(bundle, "missing"), join(env.home, "agy"));
  const result = await run();
  assert.equal(result[0].installed, false);
  assert.equal(result[1].installed, false);
  assert.equal(result[2].installed, true);
  assert.equal(result[2].status, "unknown");
  assert.equal(result[2].version, "2.41.1");
  assert.deepEqual(result[2].quotas, []);
  for (const version of ["v9.1.0", "v22.1.0"]) mkdirSync(join(env.home, ".nvm/versions/node", version), { recursive:true });
  const dirs = (await localEnvironment(env.home)).bins.filter(dir => dir.includes(".nvm"));
  assert.match(dirs[0], /v22\.1\.0/);
});

test("hung metadata clients time out and cancellation interrupts in-flight metadata requests", async t => {
  const { env, install, run } = fixture(t);
  install("claude", "2.1.335", "setInterval(() => {}, 1000)");
  env.timeout = 400;
  const result = await run();
  assert.equal(result[1].status, "unknown");
  assert.match(result[1].note!, /超时/);
  env.timeout = 8_000;
  const controller = new AbortController();
  const pending = run(controller.signal);
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(pending, {name:"AbortError"});
});
