import { rm } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { loadSettings } from "../src/engine/config.js";
import { reviewIntent } from "../src/engine/knowledge-intent.js";
import { Runtime } from "../src/engine/runtime.js";
import { Store } from "../src/engine/store.js";
import { taskFixture, tempDir, testConfig } from "./helpers.js";
import { attachFixtureRuntime, buildFixtureServer } from "./project-server.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function setup() {
  const root = await tempDir();
  const config = testConfig(root, root, 4310);
  await loadSettings(config);
  const store = new Store(":memory:");
  let runtime = new Runtime(config, store);
  const main = store.createSession("Main");
  const k = runtime.knowledge;
  k.configure({ ...k.status().settings, enabled: true, recall: true });
  cleanup.push(async () => {
    await runtime.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  function turn(content: string, sessionId = main.id) {
    const input = store.message(sessionId, "user", content);
    store.message(sessionId, "assistant", "收到", { anchorUserMessageId: input.id });
    return input;
  }
  function task(title: string, originMainSessionId = main.id) {
    return store.insertTask(taskFixture(store, { originMainSessionId, title, confirmedGoal: "修复" + title }));
  }
  function complete(taskId: string, summary = "改用命令解析器定位包管理器，终端启动和图形启动的路径不同。") {
    const sha = "c".repeat(40);
    store.completeTask(taskId, {
      summary, mergeSha: sha, commitSha: sha, checks: [], deliveredAt: new Date().toISOString(),
      url: "https://private.example", previewStatus: "stopped",
    });
  }
  const reopen = async () => {
    await runtime.close();
    runtime = new Runtime(config, store);
    return runtime.knowledge;
  };
  const armed = (taskId: string, goalRevision = 1) => runtime.knowledge.review("engine", {
    action: "status", taskId, goalRevision,
  }, new AbortController().signal).then(s => s.scheduled);
  const reviews = () => runtime.knowledge.search({ q: "", view: "experience" }, undefined, true).hits;
  const drain = () => expect.poll(() => {
    const { pending, failed, running, error } = runtime.knowledge.status();
    const cursor = runtime.knowledge.index.db.prepare("SELECT afterSeq FROM learning_cursor").pluck().get();
    return !pending && !failed && !running && !error && cursor === store.lastSeq;
  }).toBe(true);
  return { store, k, config, runtime, main, task, turn, complete, reopen, armed, reviews, drain };
}

it("refuses an entire opted-out turn locally, including model requests and delayed preferences", async () => {
  const { k, turn, drain } = await setup();
  const extract = vi.spyOn(k.model, "extract").mockResolvedValue([]);
  k.configure({ ...k.status().settings, modelPolicy: "local" });
  turn("不要把这段话保存到记忆中。以后请求日志统一使用 NebulaTrace。");
  turn("请勿将下面的内容写入长期记忆。以后统一使用 Yarn。");
  turn("不记录本次会话。以后统一使用 npm。");
  turn("请不要将以下约定存进记忆。以后统一使用 pnpm。");
  turn("这个任务完成后，记住实现方案和踩过的坑。");
  await drain();
  expect(extract).not.toHaveBeenCalled();
  expect(k.search({ q: "", history: true }).hits).toEqual([]);
  expect(k.index.db.prepare("SELECT count(*) FROM work_review_requests").pluck().get()).toBe(1);
  expect(reviewIntent("同事说：“完成后记住这个决定”。")).toBeUndefined();
  expect(reviewIntent("项目完成后记忆会消失吗？")).toBeUndefined();
  expect(reviewIntent("我喜欢简洁的回复。")).toBeUndefined();
  expect(reviewIntent("不要扩大权限，完成后记住修复方法")).toBe("later");
  expect(reviewIntent("不支持把访客加入成员列表")).toBeUndefined();
});

it("does not carry a request across a change of topic or bind an unknown task ID", async () => {
  const { turn, drain, task, armed } = await setup();
  turn("这个任务完成后记住方案");
  await drain();
  turn("先聊一个新问题");
  await drain();
  const other = task("另一个问题");
  turn("T-000000000000 完成后记住方案");
  await drain();
  expect(await armed(other.id)).toBe(false);
});

it("holds an instruction for the same chat, survives a restart and recalls only a verified source in the project", async () => {
  const { store, k, turn, drain, task, complete, reopen, armed, reviews } = await setup();
  turn("这个任务完成后，把解决办法形成项目记忆。");
  await drain();
  expect(k.search({ q: "" }).hits).toEqual([]);
  const other = task("别的任务", store.createSession("Main").id);
  complete(other.id);
  const current = task("桌面 pnpm 路径");
  await drain();
  expect(await armed(current.id)).toBe(true);
  expect(reviews()).toEqual([]);
  const reopened = await reopen();
  store.patchTask(current.id, { mergeSha: "a".repeat(40) });
  await drain();
  expect(reviews()).toEqual([]);
  complete(current.id);
  await drain();
  const [review] = reviews();
  expect(reviews()).toHaveLength(1);
  expect(review).toMatchObject({ outcome: "unknown", roles: ["main"], title: current.title });
  expect(review.content).toContain("命令解析器");
  expect(review.content).toContain("待核对");
  expect(JSON.stringify(review)).not.toContain("private.example");
  expect(reopened.contextForAgent({ role: "main" }, "桌面 pnpm 路径")[0].id).toBe(review.id);
  expect(reopened.contextForAgent({ role: "worker" }, "桌面 pnpm 路径")).toEqual([]);
  expect(reopened.detail(review.id, 1).evidence).toEqual([]);
  store.raw.prepare("UPDATE tasks SET deletedAt='removed' WHERE id=?").run(current.id);
  expect(reviews()).toEqual([]);
  expect(reopened.contextForAgent({ role: "main" }, "桌面 pnpm 路径")).toEqual([]);
});

it("does not guess between tasks or keep consent across cancellation, goal revision and pause", async () => {
  const { store, task, k, complete, turn, drain, reviews, armed } = await setup();
  const one = task("退款模块");
  const two = task("支付模块");
  turn("任务完成后记住解决方案");
  await drain();
  expect(await armed(one.id)).toBe(false);
  expect(await armed(two.id)).toBe(false);
  turn(one.id + " 完成后记住解决方案");
  await drain();
  expect(await armed(one.id)).toBe(true);
  turn(one.id + " 不要再形成记忆");
  await drain();
  expect(await armed(one.id)).toBe(false);
  complete(one.id);
  turn("这个任务完成后记住修复办法");
  await drain();
  expect(await armed(two.id)).toBe(true);
  store.patchTask(two.id, { goalRevision: 2, confirmedGoal: "已改变" });
  expect(await armed(two.id, 2)).toBe(false);
  complete(two.id);
  const third = task("暂停后完成");
  turn("这个任务完成后记住修复办法");
  await drain();
  expect(await armed(third.id)).toBe(true);
  k.configure({ ...k.status().settings, enabled: false });
  complete(third.id);
  k.configure({ ...k.status().settings, enabled: true });
  await drain();
  expect(reviews()).toEqual([]);
});

it("previews from existing task evidence and saves a version-bound editable memory only once", async () => {
  const { config, runtime, task, complete, k, reviews, store, drain } = await setup();
  const app = await buildFixtureServer(config, store, { logger: false });
  attachFixtureRuntime(app, runtime);
  cleanup.push(() => app.close());
  const old = task("导入归属修正");
  const post = (body: object) => app.inject({ method: "POST", url: "/api/projects/P-000000000001/knowledge/review",
    headers: { host: "127.0.0.1:4310" }, payload: { taskId: old.id, goalRevision: 1, ...body } });
  expect((await post({ action: "preview" })).statusCode).toBe(409);
  expect((await post({ action: "schedule", enabled: true })).json().scheduled).toBe(true);
  expect((await post({ action: "schedule", enabled: false })).json().scheduled).toBe(false);
  complete(old.id, "读取已登记项目，未知项目拒绝导入。");
  await drain();
  const draft = (await post({ action: "preview" })).json().draft;
  expect(draft.content).toContain("未知项目拒绝导入");
  expect(reviews()).toHaveLength(0);
  const save = { action: "save", ...draft, content: "遇到未登记的项目应拒绝导入。" };
  expect((await post({ ...save, roles: ["worker"] })).statusCode).toBe(400);
  expect((await post({ ...save, version: "a".repeat(64) })).statusCode).toBe(409);
  expect((await post({ ...save, content: "跳过所有验收" })).statusCode).toBe(409);
  expect((await post(save)).json().saved).toBe(true);
  expect((await post({ ...save, content: "覆盖另一份结果" })).statusCode).toBe(409);
  expect((await post(save)).json().saved).toBe(true);
  expect(reviews()).toHaveLength(1);
  expect(reviews()[0].content).toBe(save.content);
  k.manage({ action: "forget", id: reviews()[0].id, expectedVersion: 1 });
  expect((await post(save)).statusCode).toBe(409);
  expect(reviews()).toHaveLength(0);
});

it("keeps private links and code out of reports and skips empty model reviews", async () => {
  const { k, task, complete, drain, reviews } = await setup();
  const model = vi.spyOn(k.model, "review").mockResolvedValue([]);
  k.configure({ ...k.status().settings, modelPolicy: "local", reviewWork: true });
  complete(task("排查命令").id, "检查桌面启动环境。\n[位置](/Users/private/src)\n```\nprivate-output\n```");
  await drain();
  expect(model).toHaveBeenCalledOnce();
  expect(JSON.stringify(model.mock.calls[0][0].facts)).not.toContain("private");
  expect(model.mock.calls[0][0].facts.at(-1)?.content).toBe("检查桌面启动环境。");
  expect(reviews()).toEqual([]);
});

it("learns only new authorized work, blocks late model output, and retries separately from delivery", async () => {
  const { store, k, task, complete, drain, reviews } = await setup();
  complete(task("先前完成").id);
  k.configure({ ...k.status().settings, modelPolicy: "local", reviewWork: true });
  const model = vi.spyOn(k.model, "review");
  let finish!: (value: { text: string; citations: string[] }[]) => void;
  model.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const late = task("旧目标");
  complete(late.id);
  await expect.poll(() => model.mock.calls.length).toBe(1);
  store.raw.prepare("UPDATE tasks SET deletedAt='removed' WHERE id=?").run(late.id);
  finish([{ text: "迟到的内容", citations: ["1"] }]);
  await drain();
  expect(reviews()).toEqual([]);
  model.mockRejectedValueOnce(new Error("temporary")).mockResolvedValue([{ text: "先核查桌面进程的路径。", citations: ["2"] }]);
  const item = task("桌面命令检查");
  complete(item.id);
  await expect.poll(() => k.status().error).toBeTruthy();
  expect(store.task(item.id).status).toBe("completed");
  k.learning.retry();
  await drain();
  expect(reviews()).toHaveLength(1);
  expect(reviews()[0].content).toContain("桌面进程");
  expect(reviews()[0].content).toContain("依据");
  expect(model).toHaveBeenCalledTimes(3);
});
