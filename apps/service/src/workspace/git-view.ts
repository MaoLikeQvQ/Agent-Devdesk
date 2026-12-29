import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { devNull } from "node:os";
import { join, resolve, sep } from "node:path";
import type { FileDiff } from "@agent-devdesk/contracts";
import type { GitLayer, GitWorkspace, GitWorkspaceFile } from "@agent-devdesk/contracts/engine/session-edits.js";
import { AppError } from "../domain/domain.js";
import { findSystemGit } from "../engine/git-executor.js";
import { sensitive } from "../engine/knowledge-events.js";
import { safeEvidencePath } from "../engine/shared-board.js";
import { checkEnvironment } from "./session-policy.js";
import { workspaceIdentity } from "./check-inputs.js";

const unavailable = () => new AppError(409, "GIT_VIEW_UNAVAILABLE", "无法安全读取当前仓库，请核对项目与 Git 配置");
const changed = () => new AppError(409, "GIT_VIEW_CHANGED", "当前分支或文件变更已变化，请刷新列表");
const decode = (bytes: Buffer, truncated = false) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: truncated });

async function reader(cwd: string, signal: AbortSignal) {
  const env = { ...checkEnvironment(), GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_NO_REPLACE_OBJECTS: "1" };
  const git = findSystemGit(env.PATH);
  if (git.startsWith(cwd + sep) || (await realpath(git)).startsWith(cwd + sep)) throw unavailable();
  const identity = workspaceIdentity(cwd);
  return async (args: string[], mode: "list" | "config" | "patch" = "list") => {
    signal.throwIfAborted();
    if (workspaceIdentity(cwd) !== identity) throw changed();
    const limit = mode === "patch" ? 512 * 1024 : 2_000_000;
    const child = spawn(git, ["--no-optional-locks", "--no-pager", "-c", `core.hooksPath=${devNull}`,
      "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "diff.autoRefreshIndex=false",
      "-c", "core.quotePath=false", ...args],
    { cwd, env, signal, killSignal: "SIGKILL", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let size = 0;
    const code = await new Promise<number | null>((done, fail) => {
      child.once("error", fail).once("close", done);
      child.stdout.on("data", (chunk: Buffer) => {
        if (size <= limit) {
          chunks.push(chunk.subarray(0, limit - size));
          size += chunk.length;
          if (size > limit) child.kill("SIGKILL");
        }
      });
    });
    signal.throwIfAborted();
    if (size > limit && mode !== "patch") throw new AppError(413, "GIT_VIEW_LIMIT", "仓库变更列表过大");
    if (size <= limit && code !== (mode === "config" ? 1 : 0)) throw unavailable();
    return { bytes: Buffer.concat(chunks), truncated: size > limit };
  };
}

function protectedPath(file: string, roots: readonly string[]) {
  const key = (path: string) => resolve(path).normalize().toLowerCase();
  const target = key(file);
  return roots.some(root => {
    const base = key(root);
    return target === base || target.startsWith(base.endsWith(sep) ? base : base + sep) || target.startsWith(base + "-");
  });
}

const privateName = /^(?:\.config|\.docker|\.kube|\.azure|\.pki|\.gitconfig|\.yarnrc(?:\.yml)?|\.pypirc|\.authinfo|id_(?:rsa|dsa|ecdsa|ed25519)|credentials(?:\.json)?|\.credentials|\.secrets?)$/i;
async function ordinary(root: string, path: string, roots: readonly string[]) {
  if (!path || path.length > 4096 || /[\\:\p{Cc}]/u.test(path) || !safeEvidencePath(path) ||
      path.split("/").some(part => !part || /[ .]$/.test(part) || privateName.test(part))) return false;
  const file = join(root, path);
  if (protectedPath(file, roots)) return false;
  let current = root;
  for (const part of path.split("/")) {
    current = join(current, part);
    try {
      const stat = await lstat(current);
      if (current === file) return stat.isFile() && stat.nlink === 1;
      if (!stat.isDirectory()) return false;
      const nested = await lstat(join(current, '.git')).catch(error => {
        if (error.code !== 'ENOENT') throw unavailable();
      });
      if (nested) return false;
    } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
  }
  return false;
}

function entry(row: string): GitWorkspaceFile | undefined {
  if (row.startsWith("? ")) return { path: row.slice(2), untracked: true };
  const fields = row.split(" ");
  const conflict = fields[0] === "u";
  if ((!conflict && fields[0] !== "1") || fields[2] !== "N..." ||
      fields.slice(3, conflict ? 7 : 6).some(mode => !/^(000000|100644|100755)$/.test(mode))) return;
  const path = fields.slice(conflict ? 10 : 8).join(" ");
  if (conflict) return { path, conflict: true };
  const [x, y] = fields[1];
  return { path, ...(x !== "." && { staged: x }), ...(y !== "." && { unstaged: y }) };
}

async function inspect(root: string, roots: readonly string[], signal: AbortSignal) {
  signal.throwIfAborted();
  if (await realpath(root) !== resolve(root) || protectedPath(root, roots)) throw unavailable();
  const metadata = await lstat(join(root, ".git")).catch(error => {
    if (error.code !== "ENOENT") throw unavailable();
  });
  if (!metadata) return null;
  if (!metadata.isDirectory() && !(metadata.isFile() && metadata.nlink === 1)) throw unavailable();
  const git = await reader(root, signal);
  // Even status can invoke a clean driver. Do not follow external configuration or worktree overrides.
  await git(["config", "--no-includes", "--name-only", "--get-regexp",
    "^(filter\\..*\\.(clean|process|smudge)|include(if\\..*)?\\.path|core\\.(worktree|attributesfile|excludesfile)|remote\\..*\\.promisor|extensions\\.partialclone)$"], "config");
  const top = decode((await git(["rev-parse", "--show-toplevel"])).bytes).replace(/\r?\n$/, "");
  if (top !== root) throw unavailable();
  const { bytes } = await git(["status", "--porcelain=v2", "--branch", "--no-ahead-behind", "--no-renames",
    "--ignore-submodules=all", "--untracked-files=all", "-z"]);
  const view: GitWorkspace = { branch: null, head: null, files: [], omitted: 0 };
  let branch = "", head = "", remaining = 128_000;
  for (let i = 0; i < bytes.length;) {
    signal.throwIfAborted();
    const end = bytes.indexOf(0, i);
    if (end < 0) throw unavailable();
    const record = bytes.subarray(i, end);
    i = end + 1;
    if (record[0] === 35) {
      const header = decode(record);
      if (header.startsWith("# branch.head ")) branch = header.slice(14);
      if (header.startsWith("# branch.oid ")) head = header.slice(13);
      continue;
    }
    let file;
    try { file = entry(decode(record)); } catch { /* Never alias invalid bytes to a replacement character. */ }
    if (!file || view.files.length >= 1000 || file.path.length > remaining || !await ordinary(root, file.path, roots)) {
      view.omitted++;
      continue;
    }
    remaining -= file.path.length;
    view.files.push(file);
  }
  if (!branch || sensitive(branch) || !/^(?:\(initial\)|[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw unavailable();
  view.branch = branch === "(detached)" ? null : branch;
  view.head = head === "(initial)" ? null : head;
  return { view, git };
}

async function bounded<T>(request: AbortSignal, read: (signal: AbortSignal) => Promise<T>) {
  const signal = AbortSignal.any([request, AbortSignal.timeout(10_000)]);
  try {
    const value = await read(signal);
    signal.throwIfAborted();
    return value;
  } catch (error) {
    if (signal.aborted) throw new AppError(408, "GIT_VIEW_TIMEOUT", "读取 Git 变更超时或已取消");
    throw error instanceof AppError ? error : unavailable();
  }
}

export async function gitWorkspace(root: string, protectedRoots: readonly string[], signal: AbortSignal): Promise<GitWorkspace | null> {
  return bounded(signal, async s => (await inspect(root, protectedRoots, s))?.view ?? null);
}

export async function gitWorkspaceDiff(root: string, protectedRoots: readonly string[], path: string, layer: GitLayer,
  branch: string | null, head: string | null, signal: AbortSignal): Promise<FileDiff> {
  return bounded(signal, async s => {
    const source = await inspect(root, protectedRoots, s);
    if (!source || source.view.branch !== branch || source.view.head !== head ||
        (layer !== "staged" && layer !== "unstaged") || !source.view.files.some(file => file.path === path && file[layer]) ||
        !await ordinary(root, path, protectedRoots)) throw changed();
    // Literal pathspecs still recurse. Exclude descendants even for directory-to-file replacements.
    const escaped = path.replace(/[*?\[\]]/g, "\\$&");
    const { bytes, truncated } = await source.git(["diff", "--raw", "-z", "--patch", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color",
      "--ignore-submodules=all", ...(layer === "staged" ? ["--cached", ...(head ? [head] : [])] : []),
      "--", `:(top,literal)${path}`, `:(top,exclude,glob)${escaped}/**`], "patch");
    // --raw -z and --patch share one diff queue. Require exactly one regular-file record.
    const [meta, name, separator, diff, extra] = decode(bytes, truncated).split("\0");
    if (name !== path || separator !== "" || extra !== undefined ||
        !/^:(?:100644|100755|000000) (?:100644|100755|000000) [a-f0-9]+ [a-f0-9]+ [AMD]$/.test(meta)) throw changed();
    if (!diff || diff.includes("\0") || sensitive(diff)) throw unavailable();
    return { diff, truncated };
  });
}
