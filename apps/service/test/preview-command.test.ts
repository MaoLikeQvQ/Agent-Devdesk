import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { AppError } from "../src/domain/domain.js";
import { preview } from "../src/workspace/commands.js";

async function project(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "devdesk-preview-command-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: cwd, USERPROFILE: cwd, AGENT_DEVDESK_MANAGED: "1",
    AGENT_DEVDESK_DATA_DIR: join(cwd, "parent"), AGENT_DEVDESK_TOKEN: "fixture-token",
    NODE_OPTIONS: "--invalid-option", OPENAI_API_KEY: "fixture-api-key",
  };
  return { cwd, env };
}

test("a desktop preview keeps PATH and can start a real Devdesk service with closed stdin", async t => {
  const { cwd, env } = await project(t);
  const service = dirname(import.meta.dirname);
  await writeFile(join(cwd, "preview.mjs"), `
    import assert from "node:assert/strict";
    import { spawn } from "node:child_process";
    import { createServer } from "node:http";
    import { createInterface } from "node:readline";
    import { join } from "node:path";
    import { setTimeout as delay } from "node:timers/promises";
    for (const key of ["AGENT_DEVDESK_MANAGED", "AGENT_DEVDESK_TOKEN", "AGENT_DEVDESK_DATA_DIR", "NODE_OPTIONS", "OPENAI_API_KEY"])
      assert.equal(process.env[key], undefined, key);
    assert.equal(process.env.PATH, ${JSON.stringify(env.PATH)});
    const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
      cwd: ${JSON.stringify(service)}, stdio: ["ignore", "pipe", "inherit"],
      env: { ...process.env, AGENT_DEVDESK_PORT: "0", AGENT_DEVDESK_DATA_DIR: join(process.cwd(), "child") },
    });
    child.on("exit", () => process.exit(2));
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.startsWith('{"ready":true')) continue;
      const { url } = JSON.parse(line);
      await delay(200);
      createServer(async (_, res) => res.end(await (await fetch(url + "/api/health")).text()))
        .listen(Number(process.env.PORT), process.env.HOST);
    }
  `);
  const live = await preview("node preview.mjs", cwd, AbortSignal.timeout(60_000), () => {}, env);
  try {
    assert.deepEqual(await (await fetch(live.url)).json(), { ok: true });
  } finally {
    await live.close();
  }
  await assert.rejects(fetch(live.url));
});

test("early exit retains safe diagnostics even when browser_check ignores streamed output", async t => {
  const { cwd, env } = await project(t);
  await writeFile(join(cwd, "failure.mjs"), `
    console.error("x".repeat(30000));
    process.stderr.write("Authoriz");
    await new Promise(done => setTimeout(done, 40));
    console.error("ation: Bearer fixture-secret");
    console.error("-----BEGIN PRIVATE KEY-----");
    console.error("fixture-private");
    console.error("-----END PRIVATE KEY-----");
    process.stderr.write("缺少模块 preview-fixture");
    process.exitCode = 42;
  `);
  let output = "";
  await assert.rejects(preview("node failure.mjs", cwd, AbortSignal.timeout(10_000), text => { output += text; }, env),
    error => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, "PREVIEW_EXITED");
      assert.match(error.message, /退出码 42/);
      assert.match(error.message, /缺少模块 preview-fixture/);
      assert.ok(error.message.length < 1200);
      assert.doesNotMatch(error.message + output, /fixture-secret|fixture-private|x{100}/);
      return true;
    });
});

test("a slow preview reports recovery once and only retries health probes", async t => {
  const { cwd, env } = await project(t);
  await writeFile(join(cwd, "slow.mjs"), `
    import { createServer } from "node:http";
    import { writeFileSync } from "node:fs";
    writeFileSync("started", "", {flag: "wx"});
    const start = Date.now();
    createServer((_, res) => {
      res.statusCode = Date.now() - start < 4100 ? 503 : 200;
      res.end("loading");
    }).listen(Number(process.env.PORT), process.env.HOST);
  `);
  let notices = 0;
  const live = await preview("node slow.mjs", cwd, AbortSignal.timeout(15_000), () => {}, env, () => { notices++; });
  try {
    assert.equal(notices, 1);
  } finally {
    await live.close();
  }
});
