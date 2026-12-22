import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { git } from "../src/workspace/commands.js";
import { assertMergeSafe } from "../src/workflow/merge-safety.js";

async function fixture(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "devdesk-merge-safety-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const command = (...args: string[]) => git(cwd, args);
  const write = (path: string, data: string) => writeFile(join(cwd, path), data);
  const commit = async (message: string) => {
    await command("add", "-f", ".");
    await command("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", message);
    return command("rev-parse", "HEAD");
  };
  await command("init", "-b", "main");
  await write(".gitignore", "generated/\n");
  await write("local", "original");
  await write("change", "initial");
  const target = await commit("base");
  await command("checkout", "-b", "candidate");
  await write("change", "delivered");
  await write("new file", "new");
  await mkdir(join(cwd, "generated"));
  await write("generated/new", "generated");
  const candidate = await commit("candidate");
  await command("checkout", "main");
  const check = () => assertMergeSafe(cwd, target, candidate);
  return { cwd, command, write, commit, target, candidate, check };
}

test("safe fast-forward preserves unrelated staged, unstaged, ignored and untracked changes", async t => {
  const { cwd, command, write, candidate, check } = await fixture(t);
  await write("local", "staged");
  await command("add", "local");
  await write("local", "unstaged");
  await write("scratch", "draft");
  await mkdir(join(cwd, "generated"));
  await write("generated/other", "ignored");
  const status = () => command("status", "--porcelain=v1", "-z", "--ignored=matching", "-uall");
  const before = await status();
  await check();
  assert.equal(await status(), before);
  await command("merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", candidate);
  assert.equal(await command("show", ":local"), "staged");
  assert.equal(await readFile(join(cwd, "local"), "utf8"), "unstaged");
  assert.equal(await readFile(join(cwd, "generated/other"), "utf8"), "ignored");
  assert.equal(await readFile(join(cwd, "scratch"), "utf8"), "draft");
});

test("overlap is blocked even with identical staged contents, directory replacements or ignored files", async t => {
  const { cwd, command, write, check, target } = await fixture(t);
  await write("change", "local");
  await assert.rejects(check, /重叠：change/);
  await write("change", "delivered");
  await command("add", "change");
  await assert.rejects(check, /重叠：change/);
  await command("restore", "--staged", "--worktree", "change");
  await write("new file", "draft");
  await assert.rejects(check, /重叠：new file/);
  await rm(join(cwd, "new file"));
  await mkdir(join(cwd, "new file"));
  await write("new file/item", "child");
  await assert.rejects(check, /重叠：new file/);
  await rm(join(cwd, "new file"), { recursive: true });
  await write("generated", "parent");
  await assert.rejects(check, /重叠：generated\/new/);
  await rm(join(cwd, "generated"));
  await mkdir(join(cwd, "generated"));
  await write("generated/new", "secret");
  await assert.rejects(check, /重叠：generated\/new/);
  assert.equal(await readFile(join(cwd, "generated/new"), "utf8"), "secret");
  assert.equal(await command("rev-parse", "HEAD"), target);
});

test("worktree operation, stale target and divergent history prevent merge", async t => {
  const { cwd, command, write, commit, candidate, check } = await fixture(t);
  await write(".git/MERGE_HEAD", candidate);
  await assert.rejects(check, /MERGE_HEAD/);
  await rm(join(cwd, ".git/MERGE_HEAD"));
  await write("local", "diverged");
  const other = await commit("diverged");
  await assert.rejects(check, /无法快进/);
  await assert.rejects(assertMergeSafe(cwd, other, candidate), /无法快进/);
  assert.equal(await command("rev-parse", "HEAD"), other);
});
