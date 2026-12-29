import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { findSystemGit } from "../src/engine/git-executor.js";
import { gitWorkspace, gitWorkspaceDiff } from "../src/workspace/git-view.js";
import { checkEnvironment } from "../src/workspace/session-policy.js";

function repository(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "git-view-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = checkEnvironment();
  const git = (...args: string[]) => execFileSync(findSystemGit(env.PATH),
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: root, env, stdio: "pipe" });
  git("init", "-b", "main");
  const write = (path: string, content: string | Buffer) => writeFileSync(join(root, path), content);
  return { root, git, write, list: () => gitWorkspace(root, [], t.signal) };
}

test("Git view separates index and working changes without updating the index", async t => {
  const { root, git, write, list } = repository(t);
  const path = "a [1].txt";
  write(path, "base\n");
  git("add", ".");
  assert.equal((await list())?.head, null);
  git("commit", "-m", "base");
  write(path, "index\n");
  git("add", ".");
  write(path, "work\n");
  write("new", "untracked");
  const index = join(root, ".git/index");
  const before = readFileSync(index);
  const view = await list();
  assert.ok(view?.head);
  assert.equal(view.branch, "main");
  assert.deepEqual(view.files, [{ path, staged: "M", unstaged: "M" }, { path: "new", untracked: true }]);
  const diff = (file: string, layer: "staged" | "unstaged", branch = "main", head = view.head) =>
    gitWorkspaceDiff(root, [], file, layer, branch, head, t.signal);
  assert.match((await diff(path, "staged")).diff, /-base\n\+index/);
  assert.match((await diff(path, "unstaged")).diff, /-index\n\+work/);
  await assert.rejects(diff("new", "unstaged"));
  await assert.rejects(diff(path, "staged", "other"));
  await assert.rejects(diff(path, "staged", "main", "0".repeat(40)));
  assert.deepEqual(readFileSync(index), before);
});

test("Git view excludes protected paths, links and descendants of a replaced directory", async t => {
  const { root, git, write } = repository(t);
  mkdirSync(join(root, "item"));
  write("item/.env", "hidden-data\n");
  git("add", ".");
  git("commit", "-m", "base");
  rmSync(join(root, "item"), { recursive: true });
  write("item", "visible\n");
  git("add", "-A");
  write("private", "private");
  write("credentials.json", "reserved");
  write("hard", "hard");
  linkSync(join(root, "hard"), join(root, "alias"));
  const roots = [join(root, "private")];
  const view = await gitWorkspace(root, roots, t.signal);
  assert.ok(view);
  assert.deepEqual(view.files, [{ path: "item", staged: "A" }]);
  assert.ok(view.omitted >= 4);
  const patch = await gitWorkspaceDiff(root, roots, "item", "staged", view.branch, view.head, t.signal);
  assert.match(patch.diff, /visible/);
  assert.doesNotMatch(patch.diff, /hidden-data|\.env/);
});

test("Git view refuses filters, invalid text, nested folders and cancelled reads", async t => {
  const { root, git, write, list } = repository(t);
  mkdirSync(join(root, "nested"));
  assert.equal(await gitWorkspace(join(root, "nested"), [], t.signal), null);
  await assert.rejects(gitWorkspace(root, [], AbortSignal.abort()));
  write("bad", Buffer.from([0xff, 10]));
  git("add", "bad");
  await assert.rejects(gitWorkspaceDiff(root, [], "bad", "staged", "main", null, t.signal));
  write(".gitattributes", "bad filter=custom\n");
  git("config", "filter.custom.clean", "touch invoked");
  write("bad", "changed");
  await assert.rejects(list(), /无法安全读取/);
  assert.equal(existsSync(join(root, "invoked")), false);
});

test("Git view rejects unrelated Git metadata and permits registered linked worktrees", async t => {
  const { root, git, write } = repository(t);
  write("tracked", "base\n");
  git("add", "tracked");
  git("commit", "-m", "base");
  const linked = join(root, "linked");
  git("worktree", "add", "-b", "topic", linked);
  write("linked/tracked", "work\n");
  const view = await gitWorkspace(linked, [], t.signal);
  assert.equal(view?.branch, "topic");
  assert.deepEqual(view.files, [{ path: "tracked", unstaged: "M" }]);
  mkdirSync(join(root, "copy"));
  write("copy/.git", readFileSync(join(linked, ".git")));
  await assert.rejects(gitWorkspace(join(root, "copy"), [], t.signal));
});

test("conflicts have no readable layer", async t => {
  const { root, git, write, list } = repository(t);
  for (const name of ["base", "other", "main"]) {
    if (name === "other") git("switch", "-c", name);
    if (name === "main") git("switch", name);
    write("file", name + "\n");
    git("add", "file");
    git("commit", "-m", name);
  }
  assert.throws(() => git("merge", "other"));
  const view = await list();
  assert.ok(view);
  assert.deepEqual(view.files, [{ path: "file", conflict: true }]);
  await assert.rejects(gitWorkspaceDiff(root, [], "file", "unstaged", view.branch, view.head, t.signal));
});
