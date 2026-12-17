import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { PreviewStatus } from "@agent-devdesk/contracts";
import Fastify from "fastify";
import { AppError } from "../src/domain/domain.js";
import { generate, history, prototypeContext, selectVersion } from "../src/previews/prototypes.js";
import { registerPreviewRoutes } from "../src/previews/routes.js";
import { Store } from "../src/storage/store.js";
import type { runAgent } from "../src/agent/agent.js";
import { runBrowser } from "../src/verification/browser.js";
import { Workflow } from "../src/workflow/workflow.js";
import { git } from "../src/workspace/commands.js";

async function fixture(t: TestContext, agent?: typeof runAgent) {
  const data = await mkdtemp(join(tmpdir(), "agent-preview-"));
  const path = await mkdtemp(join(tmpdir(), "agent-project-"));
  const store = new Store(join(data, "test.sqlite"));
  const project = { id: randomUUID(), name: "demo", path, branch: "main" };
  store.saveProject(project);
  const workflow = new Workflow(store, data, agent ? { agent, browser: runBrowser } : undefined);
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => reply.code(error instanceof AppError ? error.status : 400).send({}));
  registerPreviewRoutes(app, workflow);
  t.after(async () => {
    await app.close();
    await workflow.close();
    store.db.close();
    for (const folder of [data, path]) await rm(folder, { recursive: true, force: true });
  });
  async function running(url: string) {
    for (let i = 0; i < 100; i++) {
      const status: PreviewStatus = (await app.inject({ method: "GET", url })).json();
      if (status.state === "running" && status.url) return status.url;
      assert.equal(status.state, "starting", status.error);
      await delay(100);
    }
    throw new Error("preview did not start");
  }
  return { data, store, project, app, running, workflow };
}

const server = `import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
createServer((req, res) => res.end(readFileSync('index.html'))).listen(Number(process.env.PORT),process.env.HOST)`;
const command = "node site.mjs";

test("explicit project launch, restart, stop and shutdown control the real loopback process", async t => {
  const { app, project, running } = await fixture(t);
  await writeFile(join(project.path, "site.mjs"), server);
  await writeFile(join(project.path, "index.html"), "project");
  const url = "/api/projects/" + project.id + "/preview";
  const post = (payload: object) => app.inject({ method: "POST", url, payload });
  assert.equal((await post({ action: "start" })).statusCode, 400);
  assert.equal((await post({ action: "start", command })).statusCode, 200);
  assert.equal((await post({ action: "start", command })).statusCode, 409);
  const first = await running(url);
  assert.equal(await (await fetch(first)).text(), "project");
  await post({ action: "restart", command });
  const second = await running(url);
  assert.equal(await (await fetch(second)).text(), "project");
  assert.equal((await post({ action: "stop" })).json().state, "stopped");
  await assert.rejects(fetch(second));
  await post({ action: "start", command });
  const third = await running(url);
  await app.close();
  await assert.rejects(fetch(third));
});

test("delivery requires the checked revision and runs only the committed files in a disposable clone", async t => {
  const { app, data, project, store, running } = await fixture(t);
  await git(project.path, ["init", "-b", "main"]);
  await writeFile(join(project.path, "site.mjs"), server);
  await writeFile(join(project.path, "index.html"), "verified");
  await git(project.path, ["add", "site.mjs", "index.html"]);
  await git(project.path, ["-c", "user.email=test@example.test", "-c", "user.name=fixture", "commit", "-m", "test"]);
  const sha = await git(project.path, ["rev-parse", "HEAD"]);
  await writeFile(join(project.path, "index.html"), "dirty");
  const task = store.saveTask({ id: randomUUID(), projectId: project.id, title: "demo", goal: "demo",
    status: "delivered", createdAt: "", updatedAt: "", revision: 1, candidateSha: sha, verificationId: randomUUID(), previewCommand: command });
  const url = "/api/tasks/" + task.id + "/preview";
  const start = (candidate: string) => app.inject({ method: "POST", url, payload: { action: "start", command, sha: candidate } });
  assert.equal((await start(sha)).statusCode, 409);
  for (const kind of ["test", "browser", "review"] as const) {
    store.saveCheck({ id: randomUUID(), taskId: task.id, success: true, sha, verificationId: task.verificationId,
      kind, revision: 1, name: kind, output: "" });
  }
  assert.equal((await start("a".repeat(40))).statusCode, 409);
  assert.equal((await start(sha)).statusCode, 200);
  assert.equal(await (await fetch(await running(url))).text(), "verified");
  store.saveTask({ ...task, goalVersion: 2 });
  assert.equal((await app.inject({ method: "GET", url })).json().url, undefined);
  await app.close();
  assert.equal((await readdir(data)).some(file => file.startsWith("preview-")), false);
});

test("prototypes are versioned, session-bound, inert, and adopted explicitly", async t => {
  const { store, data, project } = await fixture(t);
  store.setModel({ protocol: "openai-completions", baseUrl: "http://127.0.0.1:1", modelId: "test", apiKey: "fixture" });
  const id = store.createSession(project.id).id;
  const other = store.createSession(project.id).id;
  const signal = new AbortController().signal;
  const page = { title: "Example", description: "<script>alert(1)</script>", fields: [{ kind: "input", label: "name" }], actions: [] };
  const first = await generate(store, data, id, "demo", undefined, signal, async input => {
    assert.deepEqual(input.tools, []);
    return JSON.stringify([page]);
  });
  assert.equal(prototypeContext(store, id), "");
  const selected = first.versions[0].id;
  selectVersion(store, id, selected);
  const snapshot = prototypeContext(store, id);
  assert.ok(snapshot.includes(selected));
  assert.throws(() => selectVersion(store, other, selected), AppError);
  await assert.rejects(generate(store, data, other, "fork", selected, signal, async () => ""), AppError);
  const next = await generate(store, data, id, "variation", selected, signal, async input => {
    assert.ok(input.prompt.includes("Example"));
    return JSON.stringify([{ ...page, title: "Next" }]);
  });
  assert.deepEqual(next.versions.map(version => version.version), [2, 1]);
  assert.equal(prototypeContext(store, id), snapshot);
  await assert.rejects(generate(store, data, id, "invalid", undefined, signal, async () =>
    JSON.stringify([{ ...page, actions: [{ label: "bad", page: 9 }] }])), AppError);
  assert.equal(history(store, id).versions.length, 2);
  selectVersion(store, id, null);
  assert.equal(prototypeContext(store, id), "");
});

test("prototype API forwards only the adopted version to the discussion model and locks proposal selection", async t => {
  const prompts: string[] = [];
  const { app, project, store, workflow } = await fixture(t, async input => {
    prompts.push(input.prompt);
    if (input.reviewScope) return "已收到";
    return JSON.stringify([{ title: "预览专用标记", description: "", fields: [{ kind: "checkbox", label: "确认" }], actions: [] }]);
  });
  store.setModel({ protocol: "openai-completions", baseUrl: "http://127.0.0.1:1", modelId: "test", apiKey: "fixture" });
  const id = store.createSession(project.id).id;
  const url = "/api/sessions/" + id + "/prototypes";
  const response = await app.inject({ method: "POST", url, payload: { prompt: "生成一页" } });
  assert.equal(response.statusCode, 200);
  const selected = response.json().versions[0].id;
  const select = (value: string | null) => app.inject({ method: "POST", url: url + "/select", payload: { selected: value } });
  const discuss = async () => {
    workflow.discussions.message(id, "下一步");
    for (let i = 0; i < 50 && workflow.discussions.busySessionIds().includes(id); i++) await delay(10);
  };
  await discuss();
  assert.ok(!prompts[1].includes("预览专用标记"));
  assert.equal((await select(selected)).json().selected, selected);
  await discuss();
  assert.ok(prompts[2].includes("预览专用标记"));
  store.setDiscussion(id, { proposal: { revision: 1, id: randomUUID(), summary: "proposal", files: [] } });
  assert.equal((await select(null)).statusCode, 409);
  assert.ok(prompts[0].includes("生成一页"));
});
