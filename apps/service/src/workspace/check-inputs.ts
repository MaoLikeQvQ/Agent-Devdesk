import { execFile } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { constants, lstatSync, readFileSync, realpathSync, type BigIntStats } from "node:fs";
import { access, lstat, open, readdir, realpath } from "node:fs/promises";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { setImmediate as yieldToService } from "node:timers/promises";
import { promisify } from "node:util";
import type { CheckKind } from "@agent-devdesk/contracts/engine/check-plans.js";
import { findSystemGit } from "../engine/git-executor.js";
import { digest } from "./files.js";
import { checkEnvironment, sessionCommand } from "./session-policy.js";
import { checkout } from "./shared-workspace.js";

const exec = promisify(execFile);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const commands: Record<CheckKind, string> = {
  typecheck: "pnpm typecheck", test: "pnpm test", build: "pnpm build", lint: "pnpm lint",
  diff: "git diff --check", status: "git status --short",
};
type Inputs = { identity: string; commit?: string; digests: Partial<Record<CheckKind, string>> };
const script = (kind: CheckKind) => kind !== "diff" && kind !== "status";

function directory(path: string) {
  const s = lstatSync(path, { bigint: true });
  if (!s.isDirectory() || !s.ino || realpathSync(path) !== path) throw new Error();
  return [path, String(s.dev), String(s.ino), String(s.birthtimeNs)];
}

function pointer(path: string) {
  const s = lstatSync(path);
  if (!s.isFile() || s.nlink !== 1 || s.size > 4096 || realpathSync(path) !== path) throw new Error();
  return utf8.decode(readFileSync(path)).replace(/\r?\n$/, "");
}

// No process launch or repository walk on the synchronous dispatch gate. A
// branch moving forward is still the same checkout; a detached HEAD is not.
function workspace(path: string) {
  try {
    const root = realpathSync(path);
    const entity = directory(root);
    const head = checkout(root);
    const marker = join(root, ".git");
    const entry = lstatSync(marker, { throwIfNoEntry: false });
    if (!entry && head.identity === "directory") return { root, identity: digest(JSON.stringify(entity)) };
    if (!entry || head.identity === "directory") throw new Error();
    let gitDir = marker, common = marker;
    if (!entry.isDirectory()) {
      const target = /^gitdir: (.+)$/.exec(pointer(marker))?.[1];
      if (!target) throw new Error();
      gitDir = resolve(root, target);
      // Only accept linked worktrees with a matching reverse pointer.
      if (resolve(gitDir, pointer(join(gitDir, "gitdir"))) !== marker) throw new Error();
      common = resolve(gitDir, pointer(join(gitDir, "commondir")));
      if (dirname(gitDir) !== join(common, "worktrees")) throw new Error();
    } else if (lstatSync(join(marker, "commondir"), { throwIfNoEntry: false })) throw new Error();
    const ref = pointer(join(gitDir, "HEAD"));
    if (digest(JSON.stringify([gitDir, ref])) !== head.identity) throw new Error();
    if (head.branch && (ref !== `ref: refs/heads/${head.branch}` || /\.\.|@\{|[~^:?*\[\\]|\.$/.test(head.branch) ||
      head.branch.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".lock")))) throw new Error();
    const binding = [entity, head.identity, directory(gitDir), directory(common)];
    return { root, identity: digest(JSON.stringify(binding)), gitDir, common, branch: head.branch };
  } catch {
    throw new Error("无法核对项目目录或 Git 工作区身份");
  }
}

export function workspaceIdentity(root: string): string {
  return workspace(root).identity;
}

type Environment = ReturnType<typeof checkEnvironment>;
type Workspace = ReturnType<typeof workspace>;
function stamp(s: BigIntStats) {
  return [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs].join(":");
}

// Share bytes between steps and the consistency passes of *one* observation.
// Nothing is reused across observations on the strength of filesystem times.
function reader() {
  const seen = new Map<string, { stamp: string; hash: string }>();
  let remaining = 512 * 1024 * 1024;
  return async (path: string, optional = false) => {
    const s = await lstat(path, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
      if (optional && e.code === "ENOENT") return undefined;
      throw e;
    });
    if (!s) return null;
    if (!s.isFile()) throw new Error();
    const key = stamp(s);
    const cached = seen.get(path);
    if (cached?.stamp === key) return cached.hash;
    remaining -= Number(s.size);
    if (remaining < 0 || await realpath(path) !== path) throw new Error();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (stamp(await file.stat({ bigint: true })) !== key) throw new Error();
      const hash = createHash("sha256").update(`${s.mode}:`);
      const buffer = Buffer.allocUnsafe(Math.min(Number(s.size), 128 * 1024));
      for (let left = Number(s.size); left > 0;) {
        const { bytesRead } = await file.read(buffer, 0, Math.min(left, buffer.length), null);
        if (!bytesRead) throw new Error();
        hash.update(buffer.subarray(0, bytesRead));
        left -= bytesRead;
      }
      if (stamp(await file.stat({ bigint: true })) !== key) throw new Error();
      const value = hash.digest("hex");
      seen.set(path, { stamp: key, hash: value });
      return value;
    } finally { await file.close(); }
  };
}
type Read = ReturnType<typeof reader>;

async function executable(env: Environment, name: string) {
  for (const dir of env.PATH.split(delimiter).filter(Boolean)) {
    const path = join(dir, process.platform === "win32" ? `${name}.exe` : name);
    try {
      await access(path, constants.X_OK);
      if ((await lstat(await realpath(path))).isFile()) return path;
    } catch { /* Not an executable in this entry. */ }
  }
  throw new Error();
}

// Do not run pnpm --version: Corepack, package-manager selection and wrappers
// can run project code or download packages. Bind the actual tool bytes instead.
async function tool(path: string, read: Read) {
  const target = await realpath(path);
  const version = target === process.execPath ? [process.version, stamp(await lstat(target, { bigint: true }))] : await read(target);
  const manifest = /[/\\](?:pnpm|corepack)[/\\](?:bin|dist)[/\\]/.test(target)
    ? await read(join(dirname(target), "..", "package.json"), true) : null;
  return [path, target, version, manifest];
}

async function scriptTools(env: Environment, read: Read) {
  const [pnpm, node] = await Promise.all([executable(env, "pnpm"), executable(env, "node")]);
  const config = env.HOME ? await Promise.all([".npmrc", ".config/pnpm/rc"].map(p => read(join(env.HOME!, p), true))) : [];
  return [await tool(pnpm, read), await tool(node, read), config];
}

function entries(raw: string) {
  if (raw && !raw.endsWith("\0")) throw new Error();
  return raw ? raw.slice(0, -1).split("\0") : [];
}

// Never parse quoted names, split on newlines, or pass repository-provided
// filenames back as command arguments. Only directory entries drive disk reads.
async function repository(ws: Workspace, env: Environment, read: Read, status: boolean) {
  const program = findSystemGit(env.PATH);
  const target = await realpath(program);
  if (target.startsWith(ws.root + sep) || program.startsWith(ws.root + sep)) throw new Error();
  const git = async (...args: string[]) => {
    const result = await exec(program, ["--no-replace-objects", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args], {
      cwd: ws.root, encoding: "buffer", timeout: 5000, killSignal: "SIGKILL", maxBuffer: 12 * 1024 * 1024, windowsHide: true,
      env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_DIR: ws.gitDir },
    });
    if (result.stderr.length) throw new Error();
    return utf8.decode(result.stdout);
  };
  for (const path of [join(ws.gitDir!, "index"), join(ws.common!, "objects"), join(ws.common!, "refs"), join(ws.common!, "packed-refs")]) {
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (stat && !stat.isDirectory() && !stat.isFile()) throw new Error();
  }
  const local = await Promise.all([join(ws.common!, "config"), join(ws.gitDir!, "config.worktree"),
    join(ws.common!, "info/attributes"), join(ws.common!, "info/exclude"),
    ...(env.HOME ? [join(env.HOME, ".config/git/attributes"), join(env.HOME, ".config/git/ignore")] : []),
  ].map(path => read(path, true)));
  const config = await git("config", "--null", "--no-includes", "--list");
  if (entries(config).some(line => /^(?:include(?:if\..*)?\.path|core\.(?:worktree|attributesfile|excludesfile)|remote\..*\.promisor|extensions\.partialclone)(?:\n|$)/i.test(line))) throw new Error();
  if ((await git("rev-parse", "--show-toplevel")).replace(/\r?\n$/, "") !== ws.root) throw new Error();
  let commit: string | undefined;
  try {
    commit = (await git("rev-parse", "--verify", "--quiet", "HEAD^{commit}")).trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new Error();
  } catch (error) {
    if ((error as { code?: number }).code !== 1 || !ws.branch) throw error;
    // An unborn branch has no commit; do not treat a broken existing ref as empty.
    const refs = await git("for-each-ref", "--format=%(refname)", "refs/heads");
    if (refs.split("\n").includes(`refs/heads/${ws.branch}`)) throw error;
  }
  const [tree, index, others] = await Promise.all([
    commit ? git("ls-tree", "--full-tree", "-r", "-z", commit) : "",
    git("ls-files", "--stage", "-v", "-z"),
    status ? git("ls-files", "--others", "--exclude-standard", "-z").then(entries).catch(() => undefined) : undefined,
  ]);
  return { commit, tree: entries(tree), index: entries(index), others,
    config: digest(JSON.stringify([config, local, await tool(program, read)])) };
}

// Source, fixtures, manifests, workspace packages, lockfiles, dotfiles and
// unknown configuration are shared. Only narrow demonstrably specific inputs.
function relevant(path: string, kind: CheckKind) {
  if (!script(kind)) return true;
  if (/^(?:docs\/.*|(?:README|CHANGELOG|CONTRIBUTING)(?:\.[\w-]+)?)\.md$/i.test(path)) return false;
  if (/(?:^|\/)(?:eslint\.config\.|\.eslintrc(?:\.|$)|\.eslintignore$)/i.test(path)) return kind === "lint";
  if (/(?:^|\/)(?:vitest|jest|playwright)\.config\./i.test(path)) return kind === "test";
  return true;
}

function add(hash: Hash, ...values: unknown[]) {
  hash.update(JSON.stringify(values)).update("\n");
}

async function observe(ws: Workspace, kinds: readonly CheckKind[], read: Read): Promise<Inputs> {
  const env = checkEnvironment();
  const repo = ws.gitDir ? await repository(ws, env, read, kinds.includes("status")) : undefined;
  const tools = kinds.some(script) ? await scriptTools(env, read).catch(() => undefined) : undefined;
  const hashes = new Map<CheckKind, Hash>();
  for (const kind of kinds) {
    if (script(kind) ? !tools : !repo || (kind === "status" && !repo.others)) continue;
    const hash = createHash("sha256");
    add(hash, "check-inputs-v1", ws.identity, sessionCommand(commands[kind], "smart"), env, process.platform,
      process.arch, repo?.config, script(kind) ? tools : null);
    hashes.set(kind, hash);
  }
  if (repo && repo.tree.length + repo.index.length + (repo.others?.length ?? 0) > 100_000) throw new Error();
  // Git may precompose filenames that the macOS filesystem enumerates decomposed.
  const canonical = (name: string) => process.platform === "darwin" ? name.normalize() : name;
  const tracked = new Set<string>();
  const others = new Set(repo?.others?.map(canonical));
  const parents = new Set<string>([""]), statusParents = new Set<string>([""]);
  const remember = (name: string, dirs: Set<string>) => {
    if (!name || /(?:^|\/)\.{1,2}(?:\/|$)|^\//.test(name)) throw new Error();
    for (let i = name.indexOf("/"); i !== -1; i = name.indexOf("/", i + 1)) dirs.add(name.slice(0, i));
  };
  let work = 0;
  const status = hashes.get("status");
  for (const name of others) {
    if (++work % 1024 === 0) await yieldToService();
    remember(name, statusParents);
    if (status) add(status, "untracked", name);
  }
  for (const layer of ["tree", "index"] as const) {
    for (const record of repo?.[layer] ?? []) {
      if (++work % 1024 === 0) await yieldToService();
      const tab = record.indexOf("\t");
      if (tab < 1) throw new Error();
      const name = canonical(record.slice(tab + 1));
      if (layer === "index") {
        remember(name, parents);
        tracked.add(name);
      }
      for (const [kind, hash] of hashes) if (relevant(name, kind)) add(hash, layer, record);
    }
  }

  const files: { path: string; kinds: CheckKind[]; optional?: boolean }[] = [];
  const active = [...hashes.keys()], scripts = active.filter(script);
  let remaining = 50_000;
  const walk = async (relative: string, output = false) => {
    const dir = join(ws.root, relative);
    if (await realpath(dir) !== dir) throw new Error();
    const children = await readdir(dir, { withFileTypes: true, encoding: "buffer" });
    remaining -= children.length;
    if (remaining < 0) throw new Error();
    for (const child of children) {
      if (++work % 1024 === 0) await yieldToService();
      const name = utf8.decode(child.name);
      const path = relative ? `${relative}/${name}` : name;
      if (path === ".git") continue;
      if (name === ".git") throw new Error(); // Nested checkout: scope not fully known.
      const key = canonical(path);
      const generated = output || /^(?:node_modules|dist|coverage|target|\.cache|\.next|test-results|playwright-report|\.DS_Store|.*\.tsbuildinfo)$/.test(name);
      if (child.isDirectory()) {
        if (parents.has(key) || statusParents.has(key) || (!generated && scripts.length)) await walk(path, generated);
        if (name === "node_modules" && !output && scripts.length) {
          // Cover installation state without descending into the package store.
          for (const meta of [".modules.yaml", ".pnpm/lock.yaml", ".package-lock.json"]) {
            const file = `${path}/${meta}`;
            if (!tracked.has(canonical(file))) files.push({ path: file, kinds: scripts, optional: true });
          }
        }
        continue;
      }
      const affected = active.filter(kind => {
        if (tracked.has(key)) return relevant(path, kind);
        if (kind === "status") return others.has(key) || ((parents.has(canonical(relative)) || statusParents.has(canonical(relative))) &&
          (name === ".gitignore" || name === ".gitattributes"));
        if (kind === "diff") return name === ".gitattributes" && parents.has(canonical(relative));
        return (!generated || (!output && child.isSymbolicLink())) && relevant(path, kind);
      });
      if (affected.length) files.push({ path, kinds: affected });
    }
  };
  if (hashes.size) await walk("");
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  for (let i = 0; i < files.length; i += 12) {
    const batch = files.slice(i, i + 12);
    const values = await Promise.all(batch.map(f => read(join(ws.root, f.path), f.optional).catch(() => undefined)));
    for (const [index, file] of batch.entries()) {
      const value = values[index];
      if (value === null) continue; // Optional installation metadata not present.
      for (const kind of file.kinds) {
        const hash = hashes.get(kind);
        if (value === undefined) hashes.delete(kind);
        else if (hash) add(hash, "disk", file.path, value);
      }
    }
  }
  const digests: Inputs["digests"] = {};
  for (const [kind, hash] of hashes) digests[kind] = hash.digest("hex");
  return { identity: ws.identity, commit: repo?.commit, digests };
}

export async function checkInputs(root: string, kinds: readonly CheckKind[]): Promise<Inputs> {
  const ws = workspace(root);
  const result: Inputs = { identity: ws.identity, digests: {} };
  const read = reader();
  try {
    const before = await observe(ws, kinds, read);
    if (workspaceIdentity(root) !== ws.identity) return result;
    const after = await observe(ws, kinds, read);
    if (workspaceIdentity(root) !== ws.identity || before.commit !== after.commit) return result;
    if (after.commit) result.commit = after.commit;
    for (const kind of kinds) {
      const value = after.digests[kind];
      if (value && value === before.digests[kind]) result.digests[kind] = value;
    }
  } catch { /* Unknown evidence. Never expose paths, Git diagnostics or environment values. */ }
  return result;
}
