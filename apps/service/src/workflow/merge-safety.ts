import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { AppError } from "../domain/domain.js";
import { git } from "../workspace/commands.js";

const pendingOperations = [
  "index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_START",
];

function blocked(message: string): never {
  throw new AppError(409, "MERGE_BLOCKED", message);
}

async function pathInfo(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function ancestors(path: string) {
  const result: string[] = [];
  for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) result.push(path.slice(0, i));
  return result;
}

export async function assertMergeSafe(cwd: string, target: string, candidate: string, signal?: AbortSignal): Promise<void> {
  const gitDir = await git(cwd, ["rev-parse", "--absolute-git-dir"], signal);
  for (const marker of pendingOperations) {
    if (await pathInfo(join(gitDir, marker))) blocked(`目标工作区还有 Git 操作未完成（${marker}），请完成后重试合入`);
  }
  if (await git(cwd, ["rev-parse", "HEAD"], signal) !== target ||
      await git(cwd, ["merge-base", target, candidate], signal) !== target) {
    blocked("目标分支已变化或无法快进，请更新候选后重新验收");
  }

  // NUL keeps whitespace and newlines in paths. Never compare a truncated tail of a large change.
  async function records(args: string[]) {
    const limit = 4_000_000;
    const output = await git(cwd, args, signal, limit);
    if (!output) return [];
    if (output.length >= limit || !output.endsWith("\0") || output.includes("\ufffd")) {
      blocked("无法完整核对工作区路径，已停止合入");
    }
    return output.slice(0, -1).split("\0");
  }
  const changed = await records(["diff", "--no-renames", "--name-only", "-z", target, candidate, "--"]);
  const local = await records(["--no-optional-locks", "status", "--porcelain=v1", "--no-renames",
    "--ignore-submodules=none", "--untracked-files=all", "--ignored=matching", "-z"]);
  const ignoreCase = await git(cwd, ["config", "--bool", "--default=false", "core.ignorecase"], signal) === "true";
  const key = (path: string) => ignoreCase ? path.normalize("NFC").toLowerCase() : path;
  const files = new Set<string>();
  const directories = new Set<string>();
  const collapsed = new Set<string>();
  for (const entry of local) {
    if (!/^[ MADT?!]{2} /.test(entry) || entry.startsWith("AA ") || entry.startsWith("DD ")) {
      blocked("目标工作区存在未解决的冲突或无法识别的 Git 状态");
    }
    const path = key(entry.slice(3));
    if (path.endsWith("/")) collapsed.add(path.slice(0, -1));
    else files.add(path);
    for (const parent of ancestors(path)) directories.add(parent);
  }
  for (const path of changed) {
    const collision = () => blocked(`候选与本地修改或未跟踪文件重叠：${path}。请保留并处理本地改动后重试`);
    if (files.has(key(path)) || directories.has(key(path))) collision();
    // Git summarizes ignored directories. Check only the affected descendants, including symlinks.
    let insideCollapsed = false;
    for (const parent of ancestors(path)) {
      if (files.has(key(parent))) collision();
      if (collapsed.has(key(parent))) insideCollapsed = true;
      if (insideCollapsed) {
        const info = await pathInfo(join(cwd, parent));
        if (info && !info.isDirectory()) collision();
      }
    }
    if (insideCollapsed && await pathInfo(join(cwd, path))) collision();
  }
}
