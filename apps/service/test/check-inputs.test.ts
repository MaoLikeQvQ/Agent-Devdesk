import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { checkInputs, workspaceIdentity } from "../src/workspace/check-inputs.js";

const kinds = ["typecheck", "test", "build", "lint", "diff", "status"] as const;
const scripts = ["typecheck", "test", "build", "lint"] as const;

function fixture(t: TestContext) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "check-inputs-")));
  const root = join(tmp, "private project"), bin = join(tmp, "bin"), home = join(tmp, "home");
  for (const path of [root, bin, home]) mkdirSync(path);
  const old = { ...process.env };
  t.after(() => {
    for (const key of ["PATH", "HOME", "GIT_DIR", "GIT_INDEX_FILE", "NODE_OPTIONS"]) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
    rmSync(tmp, { recursive: true, force: true });
  });
  process.env.HOME = home;
  process.env.PATH = [bin, dirname(process.execPath), old.PATH].join(delimiter);
  const marker = join(tmp, "must-not-run");
  const command = (path: string, version: number) => {
    writeFileSync(path, `#!/bin/sh\necho ${version} > '${marker}'\n`);
    chmodSync(path, 0o755);
  };
  const pnpm = (version: number) => command(join(bin, process.platform === "win32" ? "pnpm.exe" : "pnpm"), version);
  pnpm(1);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" },
  }).trim();
  const write = (path: string, data: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), data);
  };
  const snapshot = () => checkInputs(root, kinds);
  return { tmp, root, home, git, command, pnpm, marker, write, snapshot };
}

test("普通目录支持空项目、规范路径和等长改写；同路径换目录实体不继承身份", async t => {
  const { root, tmp, write, snapshot } = fixture(t);
  const empty = await snapshot();
  assert.equal(empty.identity, workspaceIdentity(root));
  assert.equal(empty.commit, undefined);
  assert.deepEqual(Object.keys(empty.digests).sort(), [...scripts].sort());
  const alias = join(tmp, "alias");
  symlinkSync(root, alias, "junction");
  assert.equal(workspaceIdentity(alias), empty.identity);
  write("src/input.ts", "before");
  const file = join(root, "src/input.ts"), { atime, mtime } = statSync(file);
  const before = await snapshot();
  write("src/input.ts", "change");
  utimesSync(file, atime, mtime);
  const after = await snapshot();
  assert.equal(after.identity, empty.identity);
  for (const kind of scripts) {
    assert.ok(after.digests[kind]);
    assert.notEqual(before.digests[kind], after.digests[kind]);
  }
  renameSync(root, join(tmp, "old"));
  mkdirSync(root);
  assert.notEqual(workspaceIdentity(root), empty.identity);
});

test("选择性核对脚本配置、忽略输入、安装元数据、受限环境和工具内容，不执行 pnpm", async t => {
  const { root, home, marker, pnpm, write, snapshot } = fixture(t);
  write("package.json", '{"scripts":{"test":"DO_NOT_EXPOSE"}}');
  write("pnpm-lock.yaml", "lock");
  const base = await snapshot();
  write("docs/guide.md", "irrelevant");
  write("dist/asset.js", "output");
  process.env.NODE_OPTIONS = "--not-part-of-command";
  assert.deepEqual(await snapshot(), base);
  write("apps/web/vitest.config.ts", "one");
  const testConfig = await snapshot();
  assert.notEqual(testConfig.digests.test, base.digests.test);
  for (const kind of ["typecheck", "lint", "build"] as const) assert.equal(testConfig.digests[kind], base.digests[kind]);
  assert.equal((await checkInputs(root, ["test"])).digests.test, testConfig.digests.test);
  let last = testConfig;
  for (const change of [
    () => write("package.json", '{"scripts":{"test":"changed"}}'),
    () => write("pnpm-lock.yaml", "more"),
    () => write("node_modules/.modules.yaml", "installed"),
    () => write(".env", "PRIVATE_VALUE"),
    () => writeFileSync(join(home, ".npmrc"), "PRIVATE_TOKEN"),
    () => pnpm(2),
    () => { process.env.PATH += delimiter + home; },
  ]) {
    change();
    const next = await snapshot();
    for (const kind of scripts) {
      assert.match(next.digests[kind]!, /^[a-f0-9]{64}$/);
      assert.notEqual(next.digests[kind], last.digests[kind]);
    }
    assert.doesNotMatch(JSON.stringify(next), /private project|PRIVATE_|DO_NOT_EXPOSE/);
    last = next;
  }
  assert.equal(existsSync(marker), false);
});

test("Git 同分支分别核对提交树、暂存和磁盘；文档提交不使脚本检查失效", async t => {
  const { root, git, write, snapshot } = fixture(t);
  git("init", "-q", "-b", "main");
  const path = process.platform === "win32" ? "src/中文 space.ts" : "src/中文\tspace\nname.ts";
  write(path, "one");
  write(".gitignore", ".env\nnode_modules/\n");
  git("add", "--", path, ".gitignore");
  git("commit", "-qm", "initial");
  const before = await snapshot();
  assert.equal(before.commit, git("rev-parse", "HEAD"));
  for (const kind of kinds) assert.ok(before.digests[kind], kind);
  write(path, "two");
  git("add", "--", path);
  write(path, "one");
  const staged = await snapshot();
  assert.equal(before.commit, staged.commit);
  for (const kind of kinds) assert.notEqual(staged.digests[kind], before.digests[kind]);
  git("commit", "-qm", "advance while disk and index stay the same");
  const committed = await snapshot();
  assert.equal(committed.identity, before.identity);
  assert.equal(committed.commit, git("rev-parse", "HEAD"));
  assert.notEqual(staged.commit, committed.commit);
  for (const kind of kinds) assert.notEqual(staged.digests[kind], committed.digests[kind]);
  write(path, "two");
  const clean = await snapshot();
  for (const kind of kinds) assert.notEqual(clean.digests[kind], committed.digests[kind]);
  write("README.md", "new docs");
  git("add", "README.md");
  git("commit", "-qm", "unrelated");
  const docs = await snapshot();
  assert.notEqual(docs.commit, clean.commit);
  for (const kind of scripts) assert.equal(docs.digests[kind], clean.digests[kind]);
  write(".env", "ignored");
  const ignored = await snapshot();
  assert.notEqual(ignored.digests.test, docs.digests.test);
  assert.equal(ignored.digests.status, docs.digests.status);
  write("extra.ts", "new");
  const extra = await snapshot();
  assert.notEqual(extra.digests.test, ignored.digests.test);
  assert.notEqual(extra.digests.status, ignored.digests.status);
  assert.equal(extra.digests.diff, ignored.digests.diff);
  for (const kind of ["diff", "status", "typecheck"] as const) {
    const single = await checkInputs(root, [kind]);
    assert.deepEqual(single.digests, { [kind]: extra.digests[kind] });
  }
  renameSync(join(root, "extra.ts"), join(root, "next.ts"));
  assert.notEqual((await snapshot()).digests.test, extra.digests.test);
  rmSync(join(root, "next.ts"));
  assert.deepEqual(await snapshot(), ignored);
  git("config", "core.whitespace", "trailing-space");
  assert.notEqual((await snapshot()).digests.diff, ignored.digests.diff);
  git("switch", "-q", "-c", "other");
  assert.notEqual(workspaceIdentity(root), before.identity);
});

test("拒绝链接越界、损坏的 Git 证据和工作区内伪 Git，不继承环境的仓库绑定", async t => {
  const { root, tmp, git, marker, command, write, snapshot } = fixture(t);
  write("package.json", "{}");
  symlinkSync(tmp, join(root, "vitest.config.ts"), "junction");
  const partial = await snapshot();
  assert.equal(partial.digests.test, undefined);
  assert.ok(partial.digests.typecheck);
  rmSync(join(root, "vitest.config.ts"));
  symlinkSync(tmp, join(root, "src"), "junction");
  assert.deepEqual((await snapshot()).digests, {});
  rmSync(join(root, "src"));
  git("init", "-q", "-b", "main");
  write("a.ts", "source");
  git("add", "a.ts");
  git("commit", "-qm", "initial");
  const base = await snapshot();
  assert.ok(base.digests.status);
  process.env.GIT_DIR = join(tmp, "private");
  process.env.GIT_INDEX_FILE = join(tmp, "other-index");
  assert.deepEqual(await snapshot(), base);
  const path = process.env.PATH;
  command(join(root, process.platform === "win32" ? "git.exe" : "git"), 3);
  process.env.PATH = [root, path].join(delimiter);
  assert.deepEqual((await snapshot()).digests, {});
  assert.equal(existsSync(marker), false);
  process.env.PATH = path;
  write(".git/index", "PRIVATE_BROKEN_INDEX");
  assert.deepEqual((await snapshot()).digests, {});
  write(".git/HEAD", "PRIVATE_BAD_REF");
  assert.throws(() => workspaceIdentity(root), { message: "无法核对项目目录或 Git 工作区身份" });
});

test("校验关联工作树的双向指针，不接受另一个目录复制的指向", async t => {
  const { root, tmp, git, write } = fixture(t);
  git("init", "-q", "-b", "main");
  write("main.ts", "input");
  git("add", "main.ts");
  git("commit", "-qm", "initial");
  const linked = join(tmp, "linked");
  git("worktree", "add", "-q", "-b", "linked", linked);
  const snapshot = await checkInputs(linked, ["status"]);
  assert.equal(snapshot.commit, git("rev-parse", "HEAD"));
  assert.ok(snapshot.digests.status);
  assert.notEqual(snapshot.identity, workspaceIdentity(root));
  const copy = join(tmp, "copy");
  mkdirSync(copy);
  writeFileSync(join(copy, ".git"), `gitdir: ${join(root, ".git/worktrees/linked")}\n`);
  assert.throws(() => workspaceIdentity(copy), { message: "无法核对项目目录或 Git 工作区身份" });
});
