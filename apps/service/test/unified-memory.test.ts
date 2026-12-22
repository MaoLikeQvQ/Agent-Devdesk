import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createApi } from "../src/http/api.js";
import { Store } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";

test("workspace learning follows consent and survives folder to Git handover without mixing ungrouped chats", async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "devdesk-unified-")));
  const path = join(dir, "folder"), data = join(dir, "data");
  mkdirSync(path);
  mkdirSync(data);
  const store = new Store(join(data, "data.sqlite"));
  let fail = false;
  const workflow = new Workflow(store, data, {
    agent: async () => { if (fail) throw new Error("test failure"); return "收到"; },
    browser: async () => { throw new Error("Unexpected browser"); },
  });
  const app = createApi(workflow);
  t.after(async () => {
    await app.close();
    await workflow.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.setModel({ ...store.model(), modelId: "fixture", baseUrl: "https://model.example/v1" });
  const post = async (url: string, payload: object = {}, status = 200) => {
    const res = await app.inject({ method: "POST", url, payload });
    assert.equal(res.statusCode, status, res.body);
    return res.json();
  };
  const project = await post("/api/projects", { path });
  const main = store.ensureMain(project.id);
  const chat = (await post("/api/sessions")).id;
  const workspace = "/api/workspace-knowledge/" + project.id + "/knowledge";
  const ungrouped = "/api/workspace-knowledge/ungrouped/knowledge";
  const status = async (url: string) => (await app.inject(url + "/status")).json();
  const configure = async (url: string, enabled: boolean) =>
    post(url + "/settings", { ...(await status(url)).settings, enabled, recall: true });
  const search = async (url: string, q: string) => (await post(url + "/search", { q })).hits;
  const wait = async (pending: () => Promise<boolean>) => {
    const signal = AbortSignal.timeout(10000);
    while (await pending()) await sleep(10, undefined, { signal });
  };
  const send = async (id: string, text: string) => {
    await post("/api/sessions/" + id + "/messages", { text });
    await wait(async () => workflow.discussions.busySessionIds().includes(id));
    await wait(async () => !!(await status(id === chat ? ungrouped : workspace)).pending);
  };
  assert.equal((await status(workspace)).settings.enabled, false);
  await send(main.id, "我不吃辣");
  await configure(workspace, true);
  await configure(ungrouped, true);
  await post(ungrouped + "/documents", {}, 400);
  await send(chat, "我不吃香菜");
  await send(main.id, "请不要记住，本项目采用 Redis。");
  fail = true;
  await send(main.id, "我喜欢简洁的回复");
  fail = false;
  await send(main.id, "本项目采用 SQLite。");
  const [fact] = await search(workspace, "SQLite");
  assert.equal(fact.source.sessionId, main.id);
  assert.match(fact.source.id, /^workspace:/);
  assert.equal((await search(ungrouped, "香菜")).length, 1);
  assert.deepEqual(await search(ungrouped, "SQLite"), []);
  for (const q of ["香菜", "辣", "Redis", "简洁"]) assert.deepEqual(await search(workspace, q), []);
  const legacy = await post("/api/resources/memory", {
    projectId: project.id, target: "main", title: "旧版约定", category: "preference",
    enabled: true, content: "统一使用 Vitest", version: 0,
  });
  assert.deepEqual((await app.inject("/api/v2/projects")).json(), []);
  execFileSync("git", ["init", "--quiet", "-b", "main", path]);
  const open = "/api/projects/" + project.id + "/engine";
  const engine = await post(open);
  const base = "/api/v2/projects/" + engine.id;
  const knowledge = base + "/knowledge";
  assert.equal((await status(knowledge)).settings.enabled, true);
  assert.deepEqual(await search(knowledge, "SQLite"), [fact]);
  const memory = store.workspaceMemory!(project.id)!;
  assert.equal(memory.selectForRequest("main").preferences[0].id, "M-legacy-" + legacy.id);
  assert.equal(memory.selectForRequest("worker").preferences.length, 0);
  assert.equal((await search(knowledge, "Vitest")).length, 1);
  await post("/api/resources/memory", { ...legacy, enabled: false });
  assert.deepEqual(await search(knowledge, "Vitest"), []);
  assert.deepEqual(memory.selectForRequest("main").preferences, []);
  await configure(workspace, false);
  assert.equal((await status(knowledge)).settings.enabled, false);
  await post(base + "/stop", { confirmed: true });
  await send(main.id, "我喜欢通过项目实践学习");
  await configure(workspace, true);
  assert.equal((await post(open)).id, engine.id);
  assert.deepEqual(await search(knowledge, ""), [fact]);
  assert.deepEqual(await search(knowledge, "SQLite"), [fact]);
});
