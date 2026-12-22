import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { rm, symlink, writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { Store } from "../src/engine/store.js";
import { buildFixtureServer, fixtureApi } from "./project-server.js";
import { tempDir, testConfig, taskFixture } from "./helpers.js";

it("reads only the requested task's live changes against its recorded base", async () => {
  const dir = await tempDir(), project = join(dir, "project"), worktree = join(dir, "worktree");
  const config = testConfig(project, join(dir, "data"), 4310);
  const store = new Store(":memory:");
  const app = await buildFixtureServer(config, store, { logger: false });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    git(dir, "init", "-q", "-b", "main", project);
    for (const name of ["说明 [1].md", "deleted", "untouched", ".env.local"])
      await writeFile(join(project, name), "original\n");
    git(project, "add", ".");
    git(project, "-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "initial");
    const baseSha = git(project, "rev-parse", "HEAD");
    const task = taskFixture(store, { baseSha, worktree });
    store.insertTask(task);
    git(project, "worktree", "add", "-q", "-b", "codex/" + task.id.toLowerCase(), worktree, baseSha);
    await writeFile(join(project, "untouched"), "other checkout\n");
    await writeFile(join(worktree, "说明 [1].md"), "changed\n");
    git(worktree, "add", "-u");
    await rm(join(worktree, "deleted"));
    await writeFile(join(worktree, "新建 文件.txt"), "new body\n");
    await writeFile(join(worktree, ".env.local"), "hidden\n");
    await symlink(join(project, "untouched"), join(worktree, "link"));
    const read = (file?: string) => app.inject({
      url: fixtureApi + "/tasks/" + task.id + (file === undefined ? "/changes" : "/file-diff?" + new URLSearchParams({ path: file })),
      headers: { host: "127.0.0.1:4310" },
    });
    const listing = await read();
    expect(listing.statusCode, listing.body).toBe(200);
    expect(listing.json()).toEqual(expect.arrayContaining([
      { path: "说明 [1].md", added: 1, deleted: 1 }, { path: "deleted", added: 0, deleted: 1 },
      { path: "新建 文件.txt", untracked: true },
    ]));
    expect(listing.body).not.toContain(".env.local");
    expect((await read("说明 [1].md")).json().diff).toContain("-original\n+changed");
    expect((await read("deleted")).json().diff).toContain("-original");
    expect((await read("新建 文件.txt")).json().diff).toContain("+new body");
    for (const file of ["../untouched", "/etc/passwd", ".git/config", ".env.local", "untouched", "link", ":(glob)*", "*"])
      expect((await read(file)).statusCode, file).toBe(404);
    await writeFile(join(worktree, "big.txt"), "long line\n".repeat(60000));
    const large = (await read("big.txt")).json();
    expect(large.truncated).toBe(true);
    expect(large.diff.startsWith("diff --git")).toBe(true);
    expect(large.diff.length).toBeLessThanOrEqual(512 * 1024);
    git(worktree, "switch", "-q", "-c", "other");
    expect((await read()).statusCode).toBe(409);
  } finally {
    await app.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
