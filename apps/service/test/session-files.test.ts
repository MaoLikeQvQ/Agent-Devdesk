import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import Database from "better-sqlite3";
import { AppError } from "../src/domain/domain.js";
import { SessionFiles } from "../src/workspace/session-files.js";

function fixture(t: TestContext) {
  const db = new Database(":memory:");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "devdesk-session-files-")));
  const file = (name: string) => join(root, name);
  const read = (name: string) => readFileSync(file(name), "utf8");
  const write = (name: string, data: string | Buffer) => writeFileSync(file(name), data);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const files = new SessionFiles(db, [file("private")]);
  const prepare = (name: string, edit: Parameters<SessionFiles["prepare"]>[2]) => files.prepare(root, name, edit);
  const apply = (change: Awaited<ReturnType<SessionFiles["prepare"]>>, run = "r") =>
    files.apply(root, "s", run, change, new AbortController().signal);
  return { db, root, file, read, write, files, prepare, apply };
}

test("大文件相隔多行的局部改动不计入中间未变动的内容", async t => {
  const { write, files, root, prepare, apply } = fixture(t);
  write("main.css", "first\n" + "unchanged\n".repeat(2000) + "last\n");
  await apply(await prepare("main.css", { oldText: "first", newText: "start" }));
  await apply(await prepare("main.css", { oldText: "last", newText: "end" }));
  assert.deepEqual(files.list(root, "s"), [{ path: "main.css", added: 2, deleted: 2 }]);
  assert.doesNotMatch((await files.diff(root, "s", "main.css")).diff, /unchanged/);
});

test("同轮编辑保留用户已暂存与未暂存内容、执行权限、BOM 和换行，按原文计算净变更", async t => {
  const { root, file, write, read, files, prepare, apply } = fixture(t);
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: root, encoding: "utf8" });
  git("init", "-q");
  write("a", "staged\n");
  git("add", "a");
  const original = "\uFEFFuser\r\nold\r\nlast";
  write("a", original);
  chmodSync(file("a"), 0o755);
  const first = await prepare("a", { oldText: "old", newText: "$&" });
  const preview = files.preview(first);
  assert.match(preview.diff, /@@ -2,1 \+2,1 @@\n-old\r\n\+\$&\r\n/);
  assert.equal(read("a"), original);
  assert.deepEqual(files.list(root, "s"), []);
  await apply(first);
  assert.equal(read("a"), "\uFEFFuser\r\n$&\r\nlast");
  assert.deepEqual(await files.diff(root, "s", "a", "r"), preview);
  const next = await prepare("a", { oldText: "$&", newText: "new\r\nextra" });
  const expected = { path: "a", added: 2, deleted: 1 };
  assert.deepEqual(files.projected(root, "s", "r", next), expected);
  await apply(next);
  assert.deepEqual(files.list(root, "s", "r"), [expected]);
  assert.equal(statSync(file("a")).mode & 0o777, 0o755);
  assert.equal(git("show", ":a"), "staged\n");
  const diff = (await files.diff(root, "s", "a")).diff;
  assert.match(diff, /-old\r\n\+new\r\n\+extra\r\n/);
  assert.doesNotMatch(diff, /staged|\$&/);
  await files.undo(root, "s", "r", "a");
  assert.equal(read("a"), original);
  assert.equal(statSync(file("a")).mode & 0o777, 0o755);
  assert.equal(git("show", ":a"), "staged\n");
  assert.deepEqual(files.list(root, "s"), []);
  assert.deepEqual(files.list(root, "s", "r"), [{ ...expected, undone: true }]);
  assert.deepEqual(files.byRun(root, "s").get("r"), [{ ...expected, undone: true }]);
  assert.equal((await files.diff(root, "s", "a", "r")).diff, diff);
  await assert.rejects(files.diff(root, "s", "a"), { code: "SESSION_CHANGE_MISSING" });
});

test("整轮撤销先核对全部内容，逐文件撤销不触碰其他目标，撤销新建时仅删除未被改动的文件", async t => {
  const { root, file, write, read, files, prepare, apply } = fixture(t);
  write("a", "initial");
  await apply(await prepare("a", { oldText: "initial", newText: "edited" }));
  const created = await prepare("b", { content: "" });
  assert.deepEqual(files.projected(root, "s", "r", created), { path: "b", added: 0, deleted: 0, untracked: true });
  await apply(created);
  assert.match((await files.diff(root, "s", "b")).diff, /new file mode/);
  await apply(await prepare("c", { content: "new" }));
  write("c", "user");
  await assert.rejects(files.undo(root, "s", "r"), { code: "SESSION_FILE_CHANGED" });
  assert.equal(read("a"), "edited");
  assert.equal(read("b"), "");
  assert.equal(read("c"), "user");
  assert.equal(files.list(root, "s").length, 3);
  await files.undo(root, "s", "r", "b");
  assert.equal(existsSync(file("b")), false);
  assert.equal(read("a"), "edited");
  await assert.rejects(files.undo(root, "s", "r", "b"), { code: "SESSION_CHANGE_MISSING" });
  write("c", "new");
  await files.undo(root, "s", "r");
  assert.equal(read("a"), "initial");
  assert.equal(existsSync(file("c")), false);
  assert.deepEqual(files.list(root, "s"), []);
});

test("取消、过期预览、新建冲突及同轮外部编辑都不能覆盖现有内容", async t => {
  const { root, write, read, files, prepare, apply } = fixture(t);
  const create = await prepare("a", { content: "first" });
  await assert.rejects(files.apply(root, "s", "r", create, AbortSignal.abort()), { name: "AbortError" });
  write("a", "mine");
  await assert.rejects(apply(create), { code: "SESSION_FILE_CHANGED" });
  const stale = await prepare("a", { oldText: "mine", newText: "other" });
  write("a", "mine++");
  await assert.rejects(apply(stale), { code: "SESSION_FILE_CHANGED" });
  assert.deepEqual(files.list(root, "s"), []);
  await apply(await prepare("a", { oldText: "mine", newText: "edited" }));
  write("a", "edited++user");
  const foreign = await prepare("a", { oldText: "edited", newText: "again" });
  assert.throws(() => files.projected(root, "s", "r", foreign), { code: "SESSION_FILE_CHANGED" });
  await assert.rejects(apply(foreign), { code: "SESSION_FILE_CHANGED" });
  await assert.rejects(files.undo(root, "s", "r"), { code: "SESSION_FILE_CHANGED" });
  assert.equal(read("a"), "edited++user");
});

test("跨轮差异排除用户中间编辑，历史按项目和会话隔离", async t => {
  const { root, file, write, read, files, prepare, apply } = fixture(t);
  write("a", "a\nb\n");
  await apply(await prepare("a", { oldText: "a", newText: "A" }));
  write("a", "A\nuser\nb\n");
  await apply(await prepare("a", { oldText: "b", newText: "B" }), "next");
  assert.deepEqual(files.list(root, "s"), [{ path: "a", added: 2, deleted: 2 }]);
  const { diff } = await files.diff(root, "s", "a");
  assert.match(diff, /-a\n\+A\n/);
  assert.match(diff, /-b\n\+B\n/);
  assert.doesNotMatch(diff, /user/);
  mkdirSync(file("other"));
  for (const [dir, session] of [[file("other"), "s"], [root, "another"]]) {
    assert.deepEqual(files.list(dir, session), []);
    await assert.rejects(files.diff(dir, session, "a"), { code: "SESSION_CHANGE_MISSING" });
    await assert.rejects(files.undo(dir, session, "r"), { code: "SESSION_CHANGE_MISSING" });
  }
  await assert.rejects(files.undo(root, "s", "r"), { code: "SESSION_FILE_CHANGED" });
  await files.undo(root, "s", "next");
  assert.equal(read("a"), "A\nuser\nb\n");
  await assert.rejects(files.undo(root, "s", "r"), { code: "SESSION_FILE_CHANGED" });
});

test("即使内容相同，也须先撤销后续活动轮次的修改", async t => {
  const { root, write, read, files, prepare, apply } = fixture(t);
  write("a", "first");
  await apply(await prepare("a", { oldText: "first", newText: "v1" }));
  await apply(await prepare("a", { oldText: "v1", newText: "v2" }), "second");
  await apply(await prepare("a", { oldText: "v2", newText: "v1" }), "third");
  assert.deepEqual([...files.byRun(root, "s").keys()], ["r", "second", "third"]);
  await assert.rejects(files.undo(root, "s", "r"), { code: "SESSION_FILE_CHANGED" });
  await assert.rejects(apply(await prepare("a", { oldText: "v1", newText: "oops" })), { code: "SESSION_FILE_CHANGED" });
  assert.equal(read("a"), "v1");
  for (const run of ["third", "second", "r"]) await files.undo(root, "s", run);
  assert.equal(read("a"), "first");
});

test("准备与应用时分别检查嵌套仓库、worktree、凭据目录和变更后的父目录链接", async t => {
  const { file, write, prepare, apply } = fixture(t);
  mkdirSync(file("sub/.git"), { recursive: true });
  mkdirSync(file("worktree"));
  mkdirSync(file(".config"));
  mkdirSync(file(".kube"));
  mkdirSync(file("dir"));
  mkdirSync(file("private"));
  const boundary = await prepare("worktree/new", { content: "test" });
  write("worktree/.git", "gitdir: ../sub/.git/worktrees/folder");
  for (const path of ["sub/a", "worktree/a", ".config/data", ".kube/a", ".gitconfig", ".pypirc"]) {
    await assert.rejects(prepare(path, { content: "x" }), { code: "SESSION_FILE_DENIED" });
  }
  await assert.rejects(apply(boundary), { code: "SESSION_FILE_DENIED" });
  const redirect = await prepare("dir/a", { content: "x" });
  rmSync(file("dir"), { recursive: true });
  symlinkSync(file("private"), file("dir"));
  await assert.rejects(apply(redirect), { code: "SESSION_FILE_DENIED" });
  assert.equal(existsSync(file("private/a")), false);
});

test("拒绝越界、敏感路径、链接、非文本、非唯一替换和覆盖新建", async t => {
  const { file, write, prepare } = fixture(t);
  write("a", "aaa");
  mkdirSync(file("private"));
  mkdirSync(file("dir"));
  symlinkSync(file("a"), file("link"));
  symlinkSync(file("dir"), file("alias"));
  for (const path of ["../bad", file("absolute"), ".git/a", ".env.local", "id_rsa", "credentials.json",
    "key.pem", "openspec/spec.md", "private/file", "alias/new", "link", "a/b", "missing/new", "dir", "bad\nname"]) {
    await assert.rejects(prepare(path, { content: "text" }), err => err instanceof AppError && [400, 403].includes(err.status), path);
  }
  await assert.rejects(prepare("a", { content: "text" }), { code: "SESSION_FILE_CHANGED" });
  for (const oldText of ["", "aa", "missing"]) {
    await assert.rejects(prepare("a", { oldText, newText: "edit" }), { code: "SESSION_EDIT_AMBIGUOUS" });
  }
  await assert.rejects(prepare("a", { oldText: "aaa", newText: "aaa" }), { code: "SESSION_NO_CHANGE" });
  linkSync(file("a"), file("hard"));
  await assert.rejects(prepare("hard", { oldText: "aaa", newText: "edit" }), { code: "SESSION_FILE_DENIED" });
  for (const data of [Buffer.from([255]), "a\0", "中".repeat(200000)]) {
    write("invalid", data);
    await assert.rejects(prepare("invalid", { oldText: "a", newText: "edit" }), { code: "SESSION_FILE_INVALID" });
  }
  for (const content of ["a\0", "\ud800", "中".repeat(200000)]) {
    await assert.rejects(prepare("new", { content }), { code: "SESSION_FILE_INVALID" });
  }
});

test("同轮改回原文时清除快照，大补丁截断，重新加载清理过期记录", async t => {
  const { db, root, write, files, prepare, apply } = fixture(t);
  write("a", "old");
  await apply(await prepare("a", { oldText: "old", newText: "new" }));
  await apply(await prepare("a", { oldText: "new", newText: "old" }));
  assert.deepEqual(files.list(root, "s", "r"), []);
  const large = await prepare("large", { content: "x".repeat(512 * 1024) });
  await apply(large);
  const preview = files.preview(large);
  assert.equal(preview.truncated, true);
  assert.equal(Buffer.byteLength(preview.diff), 512 * 1024);
  assert.deepEqual(await files.diff(root, "s", "large"), preview);
  const unicode = files.preview(await prepare("多字节", { content: "汉".repeat(174762) }));
  assert.equal(unicode.truncated, true);
  assert.ok(Buffer.byteLength(unicode.diff) <= 512 * 1024 && !unicode.diff.includes("\uFFFD"));
  db.prepare("UPDATE session_file_changes SET updated=0").run();
  assert.deepEqual(new SessionFiles(db).list(root, "s"), []);
});
