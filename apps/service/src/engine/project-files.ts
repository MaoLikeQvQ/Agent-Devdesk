import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { privateReplyFilePart, type ReplyFilePreview } from "@agent-devdesk/contracts";
import { changeReaderLimits } from "@agent-devdesk/contracts/engine/change-reader.js";
import { imageType } from "../domain/attachments.js";
import type { ServerConfig } from "./config.js";
import { executeGit, spawnGit } from "./git-executor.js";
import { sensitive } from "./knowledge-events.js";
import { AppError } from "./store.js";

const maxEntries = 1000;
const maxBytes = changeReaderLimits.maxTextBytes;
const failure = (status: number, code: string) => new AppError(status, code, "项目文件不可用");
const within = (root: string, path: string) => path === root || (!relative(root, path).startsWith(`..${sep}`) && relative(root, path) !== ".." && !isAbsolute(relative(root, path)));

export function safeEvidencePath(path: string): boolean {
  const privateName = /^(?:\.env(?:\..*)?|\.ssh|\.npmrc|\.netrc|\.aws|\.gnupg|\.git|\.git-credentials|\.pidone|\.agent-devdesk|.*\.(?:pem|p12|pfx|key))$/i;
  return !sensitive(path) && !path.split("/").some(part => privateName.test(part.replace(/[ .]+$/, "")));
}

export function projectPathSegments(path: string) {
  if (path.length > 4096 || isAbsolute(path) || path.includes("\\") || path.includes("\0")) throw failure(400, "PROJECT_FILE_INVALID_PATH");
  const segments = path ? path.split("/") : [];
  if (segments.some(part => !part || part === "." || part === ".." || part === ".git" || part === ".pidone" || part === ".agent-devdesk"))
    throw failure(400, "PROJECT_FILE_INVALID_PATH");
  return segments;
}
export async function projectProtectedPaths(config: ServerConfig, worktrees: string[]) {
  const paths = [config.appRoot, config.dataDir, config.piDir, config.globalModelSettingsFile, config.globalMemoryFile, config.globalSkillsDir, config.settingsFile, ...worktrees].filter((p): p is string => !!p);
  return (await Promise.all(paths.map(async path => [resolve(path), await realpath(path).catch(() => resolve(path))]))).flat();
}

async function checked(config: ServerConfig, path: string, worktrees: string[], context?: { root: string; protectedRoots: string[] }, expectedKind?: "directory" | "file") {
  const segments = projectPathSegments(path);
  const root = context?.root ?? await realpath(config.project);
  const protectedRoots = context?.protectedRoots ?? await projectProtectedPaths(config, worktrees);
  let target = root;
  if (protectedRoots.some(p => within(p, root))) throw failure(404, "PROJECT_FILE_NOT_FOUND");
  for (const segment of segments) {
    target = join(target, segment);
    if (protectedRoots.some(p => within(p, target) || ([config.globalModelSettingsFile, config.globalMemoryFile].some(file => file && p === resolve(file)) && target.startsWith(`${p}-`))))
      throw failure(404, "PROJECT_FILE_NOT_FOUND");
    const info = await lstat(target);
    if (info.isSymbolicLink() || (target === join(root, ...segments) && expectedKind && !(expectedKind === "directory" ? info.isDirectory() : info.isFile()))) throw failure(404, "PROJECT_FILE_NOT_FOUND");
    const actual = await realpath(target);
    if (!within(root, actual) || protectedRoots.some(p => within(p, actual))) throw failure(404, "PROJECT_FILE_NOT_FOUND");
  }
  return { root, target };
}

// A force-added tracked file can live under an ignored directory. Stop as soon
// as Git reports one tracked descendant instead of collecting an entire tree.
class SearchDeadline extends Error {}

function gitTimeout(deadline?: number) {
  if (deadline === undefined) return 5000;
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new SearchDeadline();
  return Math.min(5000, remaining);
}

async function hasTracked(root: string, path: string, deadline?: number) {
  const { child, closed } = spawnGit(["ls-files", "--cached", "-z", "--", `:(literal)${path}/`], { cwd: root, timeoutMs: gitTimeout(deadline) });
  let found = false;
  child.stdout.once("data", () => { found = true; child.kill(); });
  child.stderr.resume(); child.stdin.end();
  const code = await closed;
  if (!found && code === 124 && deadline !== undefined) throw new SearchDeadline();
  if (!found && code !== 0) throw failure(503, "PROJECT_FILES_UNAVAILABLE");
  return found;
}

async function visible(root: string, entries: { path: string; kind: "directory" | "file" }[], deadline?: number) {
  if (!entries.length) return new Set<string>();
  const result = await executeGit(["check-ignore", "-z", "--stdin"], { cwd: root, stdin: entries.map(e => e.path).join("\0") + "\0", timeoutMs: gitTimeout(deadline) });
  if (result.exitCode === 124 && deadline !== undefined) throw new SearchDeadline();
  if (result.exitCode !== 0 && result.exitCode !== 1) throw failure(503, "PROJECT_FILES_UNAVAILABLE");
  const ignored = new Set(result.stdout.toString().split("\0").filter(Boolean));
  const allowed = new Set<string>();
  for (const entry of entries) {
    if (!ignored.has(entry.path) || (entry.kind === "directory" && await hasTracked(root, entry.path, deadline))) allowed.add(entry.path);
  }
  return allowed;
}

async function ensureVisible(root: string, path: string, kind: "directory" | "file") {
  const segments = projectPathSegments(path);
  for (let i = 0; i < segments.length; i++) {
    const current = segments.slice(0, i + 1).join("/");
    if (!(await visible(root, [{ path: current, kind: i === segments.length - 1 ? kind : "directory" }])).has(current))
      throw failure(404, "PROJECT_FILE_NOT_FOUND");
  }
}

function translate(error: unknown): never {
  if (error instanceof AppError) throw error;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") throw failure(404, "PROJECT_FILE_NOT_FOUND");
  if (code === "EACCES" || code === "EPERM") throw failure(403, "PROJECT_FILE_FORBIDDEN");
  throw failure(503, "PROJECT_FILES_UNAVAILABLE");
}

export async function listProjectFiles(config: ServerConfig, path: string, worktrees: string[] = []) {
  try {
    const { root, target } = await checked(config, path, worktrees);
    await ensureVisible(root, path, "directory");
    if (!(await lstat(target)).isDirectory()) throw failure(404, "PROJECT_FILE_NOT_FOUND");
    const dir = await opendir(target);
    const entries: { name: string; path: string; kind: "directory" | "file" }[] = [];
    let count = 0;
    for await (const item of dir) {
      if (++count > maxEntries) throw failure(413, "PROJECT_DIRECTORY_TOO_LARGE");
      if ((!item.isDirectory() && !item.isFile()) || item.name === ".git" || item.name === ".pidone" || item.name === ".agent-devdesk") continue;
      const childPath = path ? `${path}/${item.name}` : item.name;
      try { await checked(config, childPath, worktrees); } catch (error) { if (error instanceof AppError && error.code === "PROJECT_FILE_NOT_FOUND" || (error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      entries.push({ name: item.name, path: childPath, kind: item.isDirectory() ? "directory" : "file" });
    }
    const allowed = await visible(root, entries);
    const filtered = entries.filter(e => allowed.has(e.path));
    const directories = filtered.filter(e => e.kind === "directory");
    const ignored = new Set<string>();
    if (directories.length) {
      // Unlike the visibility check, this asks only whether directory rules match,
      // even when a descendant is tracked. It must not affect filtering files.
      const result = await executeGit(["check-ignore", "--no-index", "-z", "--stdin"], { cwd: root, stdin: directories.map(e => e.path).join("\0") + "\0", timeoutMs: gitTimeout() });
      if (result.exitCode !== 0 && result.exitCode !== 1) throw failure(503, "PROJECT_FILES_UNAVAILABLE");
      for (const path of result.stdout.toString().split("\0").filter(Boolean)) ignored.add(path);
    }
    return { entries: filtered.map(e => ignored.has(e.path) ? { ...e, gitIgnored: true as const } : e).sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "directory" ? -1 : 1) };
  } catch (error) { translate(error); }
}

// Search is intentionally separate from the directory listing: a large directory
// must be scanned incrementally rather than rejected or loaded into memory.
export async function searchProjectFiles(config: ServerConfig, query: string, worktrees: string[] = [],
  scan?: { signal: AbortSignal; accept(path: string): boolean; match(line: string): boolean }) {
  const entries: { name: string; path: string; line?: number }[] = [];
  const needle = query.trim().toLowerCase();
  if (!needle && !scan) return { entries, limited: false };
  const deadline = Date.now() + 3000;
  const maxScanned = 10000, maxResults = 200, batchSize = 64;
  let scanned = 0;
  try {
    const context = { root: await realpath(config.project), protectedRoots: await projectProtectedPaths(config, worktrees) };
    const { root } = await checked(config, "", worktrees, context);
    const pending = [""];
    while (pending.length) {
      if (Date.now() >= deadline) throw new SearchDeadline();
      const path = pending.pop()!;
      // Recheck before descent, since a directory may have changed since discovery.
      try { await checked(config, path, worktrees, context, "directory"); }
      catch (error) {
        if (error instanceof AppError && error.code === "PROJECT_FILE_NOT_FOUND" || (error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      const dir = await opendir(join(root, path));
      try {
        let done = false;
        while (!done) {
          const batch: { name: string; path: string; kind: "directory" | "file" }[] = [];
          while (batch.length < batchSize) {
            scan?.signal.throwIfAborted();
            if (Date.now() >= deadline || scanned >= maxScanned) throw new SearchDeadline();
            const item = await dir.read();
            if (!item) { done = true; break; }
            scanned++;
            if ((!item.isDirectory() && !item.isFile()) || item.name === ".git" || item.name === ".pidone" || item.name === ".agent-devdesk" || item.name.includes("\\")) continue;
            const childPath = path ? `${path}/${item.name}` : item.name;
            if (childPath.length > 4096 || (scan && !scan.accept(childPath))) continue;
            try { await checked(config, childPath, worktrees, context, item.isDirectory() ? "directory" : "file"); }
            catch (error) {
              if (error instanceof AppError && error.code === "PROJECT_FILE_NOT_FOUND" || (error as NodeJS.ErrnoException).code === "ENOENT") continue;
              throw error;
            }
            batch.push({ name: item.name, path: childPath, kind: item.isDirectory() ? "directory" : "file" });
          }
          const allowed = await visible(root, batch, deadline);
          for (const item of batch) {
            if (!allowed.has(item.path)) continue;
            if (item.kind === "directory") pending.push(item.path);
            else if (item.path.toLowerCase().includes(needle)) {
              if (scan) {
                scan.signal.throwIfAborted();
                if (Date.now() >= deadline) throw new SearchDeadline();
                try {
                  const { target } = await checked(config, item.path, worktrees, context, "file");
                  const { text } = await readCheckedFile(target, true);
                  const index = text.split("\n").findIndex(scan.match);
                  if (index >= 0) entries.push({ name: item.name, path: item.path, line: index + 1 });
                } catch (error) {
                  if (!(error instanceof AppError && [404, 413, 415].includes(error.status))) throw error;
                }
              } else entries.push({ name: item.name, path: item.path });
              if (entries.length >= (scan ? 40 : maxResults)) throw new SearchDeadline();
            }
          }
        }
      } finally { await dir.close(); }
    }
    return { entries, limited: false };
  } catch (error) {
    if (error instanceof SearchDeadline) return { entries, limited: true };
    translate(error);
  }
}

export async function readProjectFile(config: ServerConfig, path: string, worktrees: string[] = []) {
  return readWorkspaceFile(config, path, worktrees, undefined, false);
}

const imageExtensions: Record<string, Extract<ReplyFilePreview, { kind: "image" }>["mimeType"]> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
};

export async function previewProjectFile(config: ServerConfig, path: string, worktrees: string[], git = true): Promise<ReplyFilePreview> {
  try {
    const segments = projectPathSegments(path);
    if (!segments.length || !path.isWellFormed() || /[:\p{Cc}]/u.test(path))
      throw failure(400, "PROJECT_FILE_INVALID_PATH");
    if (!safeEvidencePath(path) || segments.some(part => privateReplyFilePart.test(part)))
      throw failure(404, "PROJECT_FILE_NOT_FOUND");
    const { root, target } = await checked(config, path, worktrees, undefined, "file");
    if (root !== resolve(config.project)) throw failure(409, "PROJECT_BINDING_CHANGED");
    // Nested repositories and worktrees have their own project and visibility rules.
    for (let parent = dirname(target); parent !== root; parent = dirname(parent)) {
      if (await hasGitMarker(parent)) throw failure(404, "PROJECT_FILE_NOT_FOUND");
    }
    // A registered ordinary folder can itself be a subdirectory of a repository.
    for (let parent = root; !git; parent = dirname(parent)) {
      git = await hasGitMarker(parent);
      if (parent === dirname(parent)) break;
    }
    if (git) await ensureVisible(root, path, "file");
    const mimeType = imageExtensions[extname(path).toLowerCase()];
    const limit = mimeType ? changeReaderLimits.maxImageBytes : maxBytes;
    const bytes = await readCheckedBytes(target, { singleLink: true, verifyPath: true, limit });
    if (!mimeType) return { kind: "text", text: decodeText(bytes) };
    if (imageType(bytes) !== mimeType) throw failure(415, "PROJECT_FILE_UNSUPPORTED");
    return { kind: "image", mimeType, base64: bytes.toString("base64") };
  } catch (error) { translate(error); }
}

async function hasGitMarker(directory: string) {
  try { await lstat(join(directory, ".git")); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Only the runtime may supply the admitted task worktree, never an HTTP/tool argument. */
export async function readWorkspaceFile(config: ServerConfig, path: string, worktrees: string[], taskWorktree?: string, singleLink = true) {
  try {
    if (!path) throw failure(400, "PROJECT_FILE_INVALID_PATH");
    let context;
    if (taskWorktree) {
      const root = await realpath(taskWorktree);
      if (root !== resolve(taskWorktree)) throw failure(404, "PROJECT_FILE_NOT_FOUND");
      // Legacy worktrees may live inside the application data directory.
      const protectedRoots = (await projectProtectedPaths(config, worktrees)).filter(p => !within(p, root));
      context = { root, protectedRoots };
    }
    const { root, target } = await checked(config, path, worktrees, context);
    await ensureVisible(root, path, "file");
    return await readCheckedFile(target, singleLink);
  } catch (error) { translate(error); }
}

async function readCheckedFile(target: string, singleLink: boolean) {
  const bytes = await readCheckedBytes(target, { singleLink, limit: maxBytes });
  return { text: decodeText(bytes) };
}

function decodeText(bytes: Buffer) {
  if (bytes.includes(0)) throw failure(415, "PROJECT_FILE_UNSUPPORTED");
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw failure(415, "PROJECT_FILE_UNSUPPORTED"); }
}

async function readCheckedBytes(target: string, { singleLink, verifyPath, limit }: {
  singleLink: boolean; verifyPath?: boolean; limit: number;
}) {
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || (singleLink && info.nlink !== 1)) throw failure(404, "PROJECT_FILE_NOT_FOUND");
    if (verifyPath) {
      // Git visibility checks can take time. Revalidate the opened file and its ancestors.
      const current = await lstat(target);
      if (current.dev !== info.dev || current.ino !== info.ino || await realpath(target) !== target)
        throw failure(404, "PROJECT_FILE_NOT_FOUND");
    }
    if (info.size > limit) throw failure(413, "PROJECT_FILE_TOO_LARGE");
    const buffer = Buffer.alloc((singleLink ? info.size : limit) + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size === buffer.length) throw failure(413, "PROJECT_FILE_TOO_LARGE");
    return buffer.subarray(0, size);
  } finally { await handle.close(); }
}
