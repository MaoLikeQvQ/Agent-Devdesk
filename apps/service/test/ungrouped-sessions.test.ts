import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ChatSession, Snapshot } from "@agent-devdesk/contracts";
import type { AgentInput } from "../src/agent/agent.js";
import { createApi } from "../src/http/api.js";
import { Store } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";

test("ungrouped chat needs no project, retains its own history and can be archived independently", async t => {
  const dir = mkdtempSync(join(tmpdir(), "devdesk-ungrouped-"));
  const file = join(dir, "data.sqlite");
  const store = new Store(file);
  const calls: AgentInput[] = [];
  const workflow = new Workflow(store, dir, {
    agent: async input => { calls.push(input); return "收到"; },
    browser: async () => { throw new Error("Unexpected browser"); },
  });
  const app = createApi(workflow);
  t.after(async () => {
    if (store.db.open) {
      await app.close();
      await workflow.close();
      store.db.close();
    }
    rmSync(dir, { recursive: true, force: true });
  });
  store.setModel({ ...store.model(), modelId: "global", baseUrl: "https://model.example/v1" });
  const create = async () => {
    const res = await app.inject({ method: "POST", url: "/api/sessions", payload: {} });
    assert.equal(res.statusCode, 200);
    return res.json<ChatSession>();
  };
  const first = await create();
  assert.equal(first.projectId, null);
  assert.deepEqual(store.projects(), []);
  const send = async (id: string, text: string) => {
    const res = await app.inject({ method: "POST", url: "/api/sessions/" + id + "/messages", payload: { text } });
    assert.equal(res.statusCode, 200);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(store.mainDetail(id).messages.at(-1)?.text, "收到");
  };
  await send(first.id, "聊天内容甲");
  const project = store.saveProject({ id: randomUUID(), name: "示例", path: dir, branch: "main" });
  const main = store.ensureMain(project.id);
  const second = await create();
  await send(second.id, "聊天内容乙");
  await send(first.id, "继续");
  assert.match(calls[2].prompt, /聊天内容甲/);
  assert.doesNotMatch(calls[2].prompt, /聊天内容乙/);
  assert.notEqual(calls[0].cwd, calls[1].cwd);
  for (const input of calls) {
    assert.notEqual(input.cwd, project.path);
    assert.equal(input.model.modelId, "global");
    assert.ok(input.compute?.requestLogs);
    assert.equal(input.projectId, undefined);
    assert.deepEqual(input.tools, []);
    assert.deepEqual(input.extraTools?.map(tool => tool.name), ["browser"]);
    assert.deepEqual(input.extensionPaths, []);
    assert.equal(input.reviewScope, undefined);
    assert.equal(input.requestProjectPreview, undefined);
  }
  const archive = (id: string, archived: boolean | string) => app.inject({
    method: "PUT", url: "/api/sessions/" + id + "/archive", payload: { archived },
  });
  assert.equal((await archive(first.id, "false")).statusCode, 400);
  assert.equal((await archive(first.id, true)).statusCode, 200);
  assert.equal((await archive(main.id, true)).statusCode, 200);
  const task = workflow.createTask(project, { title: "保留任务", goal: "检查" });
  const linked = store.sessions(project.id).find(s => s.taskId === task.id)!;
  assert.equal((await archive(linked.id, true)).statusCode, 200);
  assert.deepEqual(store.task(task.id), JSON.parse(JSON.stringify(task)));
  assert.equal((await archive(linked.id, false)).statusCode, 200);
  const snapshot = (await app.inject({ url: "/api/snapshot" })).json<Snapshot>();
  assert.equal(snapshot.sessions.find(s => s.id === first.id)?.archived, true);
  assert.equal(snapshot.sessions.find(s => s.id === second.id)?.archived, undefined);
  assert.equal(store.sessions(project.id).length, 2);
  await app.close();
  await workflow.close();
  store.db.close();
  const reopened = new Store(file);
  try {
    assert.equal(reopened.session(main.id).archived, true);
    assert.equal(reopened.session(first.id).archived, true);
    reopened.setSessionArchived(first.id, false);
    assert.equal(reopened.mainDetail(first.id).messages.length, 4);
    assert.equal(reopened.session(first.id).projectId, null);
    assert.equal(reopened.session(first.id).archived, false);
  } finally { reopened.db.close(); }
});

test("ungrouped sessions use the first complete reply for their title unless renamed", async t => {
  const dir = mkdtempSync(join(tmpdir(), "devdesk-recent-"));
  const store = new Store(join(dir, "data.sqlite"));
  const workflow = new Workflow(store, dir, {
    browser: async () => { throw new Error("Unexpected browser"); },
    agent: async (input, _signal, emit) => {
      if (input.userPrompt === "中断") {
        emit("agent.output_delta", "未完成的内容");
        throw new Error("连接中断");
      }
      if (input.userPrompt === "继续") return "好的。\n## **成都周末骑行路线**\n从绿道出发。";
      if (input.userPrompt === "示例") return "```js\nconst value = 1\n```";
      return "古诗中的月亮意象。以下是例子。";
    },
  });
  t.after(async () => {
    await workflow.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.setModel({ ...store.model(), modelId: "global", baseUrl: "https://model.example/v1" });
  const send = async (id: string, text: string) => {
    workflow.discussions.message(id, text);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(workflow.discussions.detail(id).busy, undefined);
    return store.session(id);
  };
  const { id } = store.createSession(null);
  assert.deepEqual(store.emptySessionIds(), [id]);
  assert.equal((await send(id, "中断")).name, "中断");
  assert.deepEqual(store.emptySessionIds(), []);
  const named = await send(id, "继续");
  assert.equal(named.name, "成都周末骑行路线");
  assert.equal(named.nameVersion, 2);
  assert.equal((await send(id, "其他主题")).name, named.name);
  assert.equal((await send(store.createSession(null).id, "解读")).name, "古诗中的月亮意象");
  assert.equal((await send(store.createSession(null).id, "示例")).name, "示例");

  const manual = store.createSession(null);
  const pending = send(manual.id, "解读");
  store.renameSession(manual.id, "我的标题", 1);
  assert.equal((await pending).name, "我的标题");
});

test("recent workspace chats follow message time across projects and tasks, ignoring metadata", async t => {
  const dir = mkdtempSync(join(tmpdir(), "devdesk-recent-order-"));
  const store = new Store(join(dir, "data.sqlite"));
  const workflow = new Workflow(store, dir);
  const app = createApi(workflow);
  t.after(async () => {
    await app.close();
    await workflow.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const project = store.saveProject({ id: randomUUID(), name: "项目", path: dir, branch: "main" });
  const main = store.ensureMain(project.id);
  const ungrouped = store.createSession(null);
  const task = workflow.createTask(project, { title: "任务", goal: "验收" });
  const linked = store.sessions(project.id).find(item => item.taskId === task.id)!;
  const recent = async () => (await app.inject({ url: "/api/snapshot" })).json<Snapshot>().recentSessions;
  store.chat(main.id, "system", "状态更新");
  store.message(task.id, "taskLead", "任务准备中");
  assert.deepEqual(await recent(), []);
  const first = store.chat(ungrouped.id, "user", "提问");
  await new Promise(resolve => setTimeout(resolve, 5));
  const second = store.chat(main.id, "user", "项目提问");
  await new Promise(resolve => setTimeout(resolve, 5));
  store.message(task.id, "user", "任务提问");
  const third = store.message(task.id, "taskLead", "任务答复");
  store.chat(main.id, "system", "已完成");
  store.renameSession(ungrouped.id, "手动标题", 1);
  assert.deepEqual(await recent(), [
    { id: linked.id, lastMessageAt: third.createdAt },
    { id: main.id, lastMessageAt: second.createdAt },
    { id: ungrouped.id, lastMessageAt: first.createdAt },
  ]);
  store.setSessionArchived(linked.id, true);
  const reply = store.chat(ungrouped.id, "assistant", "答复");
  assert.deepEqual(await recent(), [
    { id: ungrouped.id, lastMessageAt: reply.createdAt },
    { id: main.id, lastMessageAt: second.createdAt },
  ]);
});
