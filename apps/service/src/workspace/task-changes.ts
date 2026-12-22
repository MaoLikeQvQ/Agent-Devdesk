import { lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { FileChange, FileDiff } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import { spawnGit } from "../engine/git-executor.js";
import { safeEvidencePath } from "../engine/shared-board.js";

type Source = { worktree?: string | null; baseSha?: string | null };
const diffOptions = ["--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--ignore-submodules=all"];
const unavailable = () => new AppError(409, "TASK_DIFF_UNAVAILABLE", "无法读取任务差异，请核对工作区与任务分支");
const missing = () => new AppError(404, "FILE_DIFF_MISSING", "该文件没有可查看的任务变更，请刷新列表");

function allowed(path: string) {
  return path.length <= 4096 && !/[\\:\0]/.test(path) &&
    path.split("/").every(part => part && part !== "." && part !== "..") && safeEvidencePath(path);
}

async function workspace(task: Source, branch: string, request: AbortSignal) {
  const { worktree, baseSha } = task;
  if (!worktree || !baseSha) return;
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseSha)) throw unavailable();
  const cwd = await realpath(worktree).catch(error => {
    if (error.code !== "ENOENT") throw unavailable();
  });
  if (!cwd) return;
  if (cwd !== resolve(worktree)) throw unavailable();
  const signal = AbortSignal.any([request, AbortSignal.timeout(10_000)]);

  // Keep only the beginning of a patch. Never parse a cut-off NUL record as a filename.
  const git = async (args: string[], patch = false) => {
    const limit = patch ? 512 * 1024 : 2_000_000;
    const { child, closed } = spawnGit([
      "--no-optional-locks", "--no-replace-objects", "--literal-pathspecs",
      "-c", "core.fsmonitor=false", "-c", "core.quotePath=false", ...args,
    ], { cwd, signal, env: { GIT_NO_LAZY_FETCH: "1" } });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      if (size < limit) chunks.push(chunk.subarray(0, limit - size));
      size += chunk.length;
    });
    child.stderr.resume();
    child.stdin.end();
    const code = await closed;
    if (signal.aborted) throw new AppError(408, "TASK_DIFF_TIMEOUT", "读取任务差异超时或已取消");
    if (code !== 0 && !(code === 1 && args.includes("--no-index") && patch)) throw unavailable();
    if (!patch && size > limit) throw new AppError(413, "TASK_CHANGES_LIMIT", "任务变更列表过大");
    return { text: Buffer.concat(chunks).toString(), truncated: size > limit };
  };

  // Empty prefix proves Git is rooted here, not in an enclosing checkout.
  const head = await git(["rev-parse", "--show-prefix", "--symbolic-full-name", "HEAD"]);
  if (head.text !== "\nrefs/heads/" + branch + "\n") throw unavailable();
  return { cwd, git, baseSha };
}

async function changes(source: NonNullable<Awaited<ReturnType<typeof workspace>>>, file?: string) {
  const { git, baseSha } = source;
  const paths = file ? [file] : [];
  const stats = await git(["diff", ...diffOptions, "--numstat", "-z", baseSha, "--", ...paths]);
  const result: FileChange[] = [];
  for (const row of stats.text.split("\0")) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(row);
    if (!match) continue;
    const [, added, deleted, path] = match;
    if (allowed(path)) result.push(added === "-" ? { path } : { path, added: Number(added), deleted: Number(deleted) });
  }
  const untracked = await git(["ls-files", "--others", "--exclude-standard", "-z", "--", ...paths]);
  for (const path of untracked.text.split("\0")) {
    if (allowed(path)) result.push({ path, untracked: true });
  }
  return result;
}

export async function taskChanges(task: Source, branch: string, request: AbortSignal): Promise<FileChange[]> {
  const source = await workspace(task, branch, request);
  return source ? changes(source) : [];
}

export async function taskFileDiff(task: Source, branch: string, path: string, request: AbortSignal): Promise<FileDiff> {
  if (!allowed(path)) throw missing();
  const source = await workspace(task, branch, request);
  if (!source) throw missing();
  const { git, cwd, baseSha } = source;
  const file = join(cwd, path);
  let target = cwd;
  for (const part of path.split("/")) {
    target = join(target, part);
    const stat = await lstat(target).catch(error => {
      if (error.code !== "ENOENT") throw missing();
    });
    if (!stat) break; // A tracked file or its entire directory may have been deleted.
    if (target === file) {
      if (!stat.isFile() || stat.nlink !== 1) throw missing();
    } else if (!stat.isDirectory()) throw missing();
  }
  const change = (await changes(source, path)).find(item => item.path === path);
  if (!change) throw missing();
  const args = change.untracked
    ? ["--no-index", "--", process.platform === "win32" ? "NUL" : "/dev/null", path === "-" ? "./-" : path]
    : [baseSha, "--", path];
  const patch = await git(["diff", ...diffOptions, ...args], true);
  return { diff: patch.text, truncated: patch.truncated };
}
