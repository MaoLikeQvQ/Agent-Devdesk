import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { Store } from "../src/storage/store.js";
import { assertReviewCurrent, inspectExternalReview } from "../src/workflow/external-review.js";
import { proposalHash } from "../src/workflow/proposals.js";
import { Workflow } from "../src/workflow/workflow.js";
import { git } from "../src/workspace/commands.js";
import { digest, proposalFiles } from "../src/workspace/files.js";

async function fixture(t: TestContext) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "external-review-")));
  const root = join(tmp, "project"), data = join(tmp, "data");
  mkdirSync(root);
  mkdirSync(data);
  const store = new Store(join(data, "data.sqlite"));
  let calls = 0;
  const unexpected = async () => { calls++; throw new Error("不应调用模型或浏览器"); };
  const workflow = new Workflow(store, data, { agent: unexpected, browser: unexpected });
  t.after(async () => {
    await workflow.close();
    store.db.close();
    rmSync(tmp, { recursive: true, force: true });
    assert.equal(calls, 0);
  });
  const project = { id: randomUUID(), path: root, name: "共享项目", branch: "test" };
  store.saveProject(project);
  await git(root, ["init", "-b", project.branch]);
  await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false",
    "commit", "--allow-empty", "-m", "fixture"]);
  const baseSha = await git(root, ["rev-parse", "HEAD"]);
  const draft = workflow.createTask(project, { title: "外部复验", goal: "生成结果", testCommand: "node --version" });
  const id = draft.id, changeId = "task-" + id.slice(0, 12);
  const path = join(root, "openspec", "changes", changeId);
  mkdirSync(join(path, "specs", "result"), { recursive: true });
  writeFileSync(join(path, "proposal.md"), "## Why\n\nExpose results\n\n## What Changes\n\n- Add output\n");
  writeFileSync(join(path, "design.md"), "## Design\n\nWrite results\n");
  writeFileSync(join(path, "specs", "result", "spec.md"), [
    "## ADDED Requirements", "### Requirement: Result", "The CLI SHALL print results.",
    "#### Scenario: Run", "- **WHEN** invoked", "- **THEN** results appear", "",
  ].join("\n"));
  const mark = (done: boolean) => writeFileSync(join(path, "tasks.md"), "- [" + (done ? "x" : " ") + "] 1.1 Print results\n");
  mark(false);
  const proposal = { ...proposalFiles(path, 1), baseSha, targetBranch: project.branch, approvedAt: draft.createdAt };
  store.saveProposal(id, proposal);
  store.saveTask({ ...draft, revision: 1, status: "failed", workspaceMode: "shared", worktree: root, changeId,
    targetBranch: project.branch, baseSha, planHash: proposalHash(proposal), verification: "non_application",
    resumeAt: "implement", progress: { total: 1, complete: 0, remaining: 1 },
    deliveryPolicy: { approval: "human", evidenceRequired: true } });
  const inspect = () => inspectExternalReview(workflow, id);
  const confirmation = async () => {
    const { eligible, reason, revision, goalVersion, updatedAt, snapshot } = await inspect();
    assert.ok(eligible && snapshot, reason);
    return { revision, goalVersion, updatedAt, snapshot, confirmed: true as const };
  };
  const run = async () => {
    assert.equal((await workflow.startExternalReview(id, await confirmation())).status, "verifying");
    const end = Date.now() + 30000;
    while (workflow.isActive(id) && Date.now() < end) await wait(20);
    return store.task(id);
  };
  return { id, root, store, workflow, inspect, mark, confirmation, run, path, proposal };
}

test("外部复验读取实际清单，拒绝未确认、过期、范围变化和基线变化", async t => {
  const { id, root, store, workflow, inspect, mark, confirmation, path, proposal } = await fixture(t);
  assert.equal((await inspect()).progress?.remaining, 1);
  mark(true);
  const worker = { id: "worker", title: "检查", goal: "验证输出", writePaths: [], dependsOn: [] };
  store.update(id, { team: { round: 1, workers: [{ ...worker, status: "running" }] } });
  assert.equal((await inspect()).eligible, false);
  store.update(id, { team: { round: 1, workers: [{ ...worker, status: "completed" }] } });
  const input = await confirmation();
  assert.equal(store.task(id).progress?.complete, 0);
  await assert.rejects(workflow.startExternalReview(id, { ...input, confirmed: false as never }));
  await assert.rejects(workflow.startExternalReview(id, { ...input, goalVersion: 2 }));
  writeFileSync(join(root, "later.txt"), "new");
  await assert.rejects(workflow.startExternalReview(id, input));
  const current = await confirmation();
  store.saveTask({ ...store.task(id), testCommand: "node -v" });
  await assert.rejects(workflow.startExternalReview(id, current));
  store.saveProposal(id, { ...proposal, approvedAt: undefined });
  assert.equal((await inspect()).eligible, false);
  store.saveProposal(id, proposal);
  await git(root, ["branch", "-m", "changed"]);
  assert.equal((await inspect()).eligible, false);
  await git(root, ["branch", "-m", "test"]);
  writeFileSync(join(path, "tasks.md"), "- [x] Different scope\n");
  assert.equal((await inspect()).eligible, false);
  assert.equal(store.checks(id).length, 0);
});

test("失败保留证据，复验只接收新批次，保留暂存区和原分支", async t => {
  const { id, root, store, mark, run, inspect } = await fixture(t);
  mark(true);
  writeFileSync(join(root, "user.txt"), "staged");
  await git(root, ["add", "user.txt"]);
  writeFileSync(join(root, "user.txt"), "unstaged");
  const before = await git(root, ["status", "--porcelain"]);
  store.update(id, { testCommand: 'node -e "process.exit(1)"' });
  const failed = await run();
  assert.equal(failed.status, "failed");
  assert.equal(store.checks(id)[0]?.success, false, failed.error);
  assert.equal((await inspect()).eligible, true);
  store.update(id, { testCommand: "node --version" });
  const task = await run();
  assert.equal(task.status, "delivered", task.error);
  assert.equal(task.progress?.complete, 1);
  assert.notEqual(task.verificationId, failed.verificationId);
  const [failedTest, passed, review] = store.checks(id);
  assert.equal(review.delivery?.verificationId, task.verificationId);
  assert.equal(review.delivery?.candidateSha, task.candidateSha);
  assert.equal(review.delivery?.evidence[0]?.kind, "test");
  assert.deepEqual(review.delivery?.evidence.map(item => "checkRef" in item && item.checkRef), [passed.id]);
  assert.notEqual(passed.id, failedTest.id);
  assert.equal(store.runs(id).length, 0);
  assert.equal(await git(root, ["status", "--porcelain"]), before);
  assert.equal(await git(root, ["rev-parse", "HEAD"]), task.baseSha);
  assert.equal((await inspect()).eligible, false);
});

test("预览等待导致的时间戳刷新不使复验失效，命令变化仍被拦截", async t => {
  const { store, id, workflow, mark, path } = await fixture(t);
  mark(true);
  const hash = proposalFiles(path, 1).files.find(item => item.path === "tasks.md")!;
  const verified = store.update(id, { status: "verifying", completedTasksHash: digest(hash.content) });
  const signal = new AbortController().signal;
  await wait(5);
  store.update(id, { recoveryState: "retrying" });
  const current = store.update(id, { recoveryState: undefined });
  assert.notEqual(verified.updatedAt, current.updatedAt);
  assertReviewCurrent(workflow, verified, signal);
  store.update(id, { testCommand: "node -v" });
  assert.throws(() => assertReviewCurrent(workflow, verified, signal));
});

test("停止复验和检查期间写入新文件都不能签发交付报告", async t => {
  const { store, id, workflow, mark, confirmation, run } = await fixture(t);
  mark(true);
  await workflow.startExternalReview(id, await confirmation());
  workflow.action(id, "cancel");
  const deadline = Date.now() + 5000;
  while (workflow.isActive(id) && Date.now() < deadline) await wait(20);
  assert.equal(store.task(id).status, "interrupted");
  store.update(id, { testCommand: "node -e \"require('node:fs').writeFileSync('output.txt', 'new')\"" });
  const changed = await run();
  assert.equal(changed.status, "failed");
  assert.match(changed.error ?? "", /共享目录或暂存内容已变化/);
  assert.equal(store.checks(id).some(check => check.kind === "review"), false);
});

async function commit(root: string) {
  await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false",
    "commit", "--allow-empty", "-m", "external work"]);
  return git(root, ["rev-parse", "HEAD"]);
}

test("同分支后继提交只允许独立复验，保留原批准基线并拒绝跨提交复用确认", async t => {
  const { id, root, workflow, store, mark, inspect, confirmation, run, proposal } = await fixture(t);
  mark(true);
  const stale = await confirmation();
  await git(root, ["add", "openspec"]);
  const first = await commit(root);
  const review = await inspect();
  assert.equal(review.headSha, first);
  assert.equal(review.baseSha, proposal.baseSha);
  assert.equal(review.progress?.complete, 1);
  assert.equal(review.blocked, true);
  assert.equal(review.eligible, true, review.reason);
  await assert.rejects(workflow.startExternalReview(id, stale));
  const previous = await confirmation();
  const head = await commit(root);
  await assert.rejects(workflow.startExternalReview(id, previous));
  assert.equal(store.checks(id).length, 0);
  const delivered = await run();
  assert.equal(delivered.status, "delivered", delivered.error);
  assert.equal(delivered.reviewHeadSha, head);
  assert.equal(delivered.baseSha, proposal.baseSha);
  assert.equal(store.proposal(id, 1)?.baseSha, proposal.baseSha);
  assert.equal(await git(root, ["rev-parse", "HEAD"]), head);
  assert.equal(await git(root, ["status", "--porcelain"]), "");
});

test("切换分支、历史重写和冲突均保留已读磁盘进度，禁止复验", async t => {
  const { root, mark, inspect } = await fixture(t);
  mark(true);
  await git(root, ["switch", "-c", "other"]);
  const wrong = await inspect();
  assert.equal(wrong.progress?.complete, 1);
  assert.equal(wrong.eligible, false);
  await git(root, ["checkout", "--orphan", "replacement"]);
  await commit(root);
  await git(root, ["branch", "-M", "test"]);
  const rewritten = await inspect();
  assert.equal(rewritten.progress?.complete, 1);
  assert.equal(rewritten.eligible, false);
  assert.match(rewritten.reason!, /原任务基线/);
  await git(root, ["reset", "--soft", "other"]);
  writeFileSync(join(root, "conflict"), "one");
  await git(root, ["add", "conflict"]);
  await commit(root);
  await git(root, ["switch", "other"]);
  writeFileSync(join(root, "conflict"), "two");
  await git(root, ["add", "conflict"]);
  await commit(root);
  await git(root, ["switch", "test"]);
  await assert.rejects(git(root, ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "merge", "other"]));
  const conflict = await inspect();
  assert.equal(conflict.progress?.complete, 1);
  assert.equal(conflict.eligible, false);
  assert.match(conflict.reason!, /冲突/);
});
