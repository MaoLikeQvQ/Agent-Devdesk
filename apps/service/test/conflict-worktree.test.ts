import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { resolveConflict } from "../src/workflow/conflict-worktree.js";
import { git } from "../src/workspace/commands.js";

async function fixture(t: TestContext, path = "src/a [1].tsx", suffix = "") {
  const cwd = await mkdtemp(join(tmpdir(), "devdesk-conflict-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const command = (...args: string[]) => git(cwd, args);
  await command("init", "-q");
  await command("config", "user.name", "Test");
  await command("config", "user.email", "test@example.org");
  await mkdir(dirname(join(cwd, path)), { recursive: true });
  async function commit(value: string) {
    await writeFile(join(cwd, path), value + suffix);
    await command("add", ".");
    await command("commit", "-qm", value);
    return command("rev-parse", "HEAD");
  }
  await writeFile(join(cwd, "other"), "base");
  const base = await commit("base");
  const left = await commit("left");
  await command("checkout", "-qb", "incoming", base);
  await writeFile(join(cwd, "other"), "incoming");
  const right = await commit("right");
  await writeFile(join(cwd, "other"), "local");
  const worktrees = await command("worktree", "list", "--porcelain");
  async function preserved() {
    assert.equal(await command("worktree", "list", "--porcelain"), worktrees);
    assert.equal(await command("rev-parse", "HEAD"), right);
    assert.equal(await readFile(join(cwd, "other"), "utf8"), "local");
  }
  return { cwd, left, right, command, path, preserved };
}

test("repair retries unresolved markers and includes the clean merge without touching either checkout", async t => {
  const { cwd, left, right, path, command, preserved } = await fixture(t);
  const tree = await resolveConflict(cwd, left, right, async (dir, paths, attempt, feedback) => {
    assert.deepEqual(paths, [path]);
    const content = await readFile(join(dir, path), "utf8");
    assert.match(content, /<<<<<<<.*\nleft\n=======\nright/);
    if (attempt === 1) return;
    assert.match(feedback, /冲突标记/);
    await writeFile(join(dir, path), "left and right\n");
  }, new AbortController().signal);
  assert.equal(await command("show", tree + ":" + path), "left and right");
  assert.equal(await command("show", tree + ":other"), "incoming");
  await preserved();
});

test("refuses out-of-scope edits, caps retries and removes cancelled conflict worktrees", async t => {
  const { cwd, left, right, preserved } = await fixture(t);
  const controller = new AbortController();
  await assert.rejects(resolveConflict(cwd, left, right, async dir => {
    await writeFile(join(dir, "other"), "overwrite");
  }, controller.signal), /超出冲突文件范围/);
  let attempts = 0;
  await assert.rejects(resolveConflict(cwd, left, right, async () => { attempts++; }, controller.signal), /已尝试 3 次/);
  assert.equal(attempts, 3);
  await assert.rejects(resolveConflict(cwd, left, right, async () => controller.abort(), controller.signal), { name: "AbortError" });
  await preserved();
});

test("does not delegate binary or archived conflicts", async t => {
  for (const [name, suffix] of [["image", "\0"], ["openspec/changes/archive/test/tasks.md", ""]]) {
    const { cwd, left, right, preserved } = await fixture(t, name, suffix);
    await assert.rejects(resolveConflict(cwd, left, right, async () => assert.fail(), new AbortController().signal),
      { code: "CONFLICT_MANUAL" });
    await preserved();
  }
});
