import Database from "better-sqlite3";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { projectIdSchema } from "@agent-devdesk/contracts/engine/projects.js";
import { sensitive } from "./knowledge-events.js";
import type { LocalContext, LocalOwner } from "./local-types.js";

export interface Binding {
  owner: LocalOwner;
  root: string;
  storageId?: string;
  workspaceId?: string | null;
  commonDir?: string;
}

// Match WorkspaceMemories.get, including macOS's two temporary directory aliases.
function canonical(path: string) {
  return process.platform === "darwin" && /^\/(var|tmp)\//.test(path) ? "/private" + path : path;
}

/** Start with registrations, never with a directory listing or a reservation. */
export function bindings(ctx: LocalContext) {
  const { projects, scopes } = ctx.registry.memoryBindings();
  const base = ctx.registry.config.root;
  const ungrouped = join(base, "ungrouped");
  const all = new Map<string, Binding>();
  all.set("global", { root: base, owner: { scope: "global", id: "global", name: "全局" } });
  const id = scopes.get(ungrouped);
  if (id) all.set(id, {
    root: ungrouped, storageId: id, workspaceId: null,
    owner: { scope: "ungrouped", id, name: "未分组" },
  });

  function add(root: string, name: string, workspaceId?: string, commonDir?: string) {
    const storageId = scopes.get(root);
    const key = storageId ?? workspaceId!;
    if (!key || root === ungrouped || root === base) throw new Error("Invalid project binding");
    if (!name || sensitive(name) || /[\\/\u0000-\u001f]/.test(name)) name = "项目";
    const current = all.get(key);
    if (current && (current.root !== root || current.workspaceId || !workspaceId))
      throw new Error("Ambiguous project binding");
    all.set(key, {
      root, storageId, workspaceId, commonDir: current?.commonDir ?? commonDir,
      owner: { scope: "project", id: key, name: name.slice(0, 150) },
    });
  }
  for (const project of projects) add(project.root, basename(project.root), undefined, project.commonDir);
  for (const project of ctx.store.projects()) add(canonical(project.path), project.name, project.id);
  return all;
}

function directory(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return false;
  if (!isAbsolute(path) || !info.isDirectory() || realpathSync.native(path) !== path)
    throw new Error("Invalid directory");
  return true;
}

function pointer(path: string) {
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > 4096) throw new Error("Invalid repository pointer");
  return readFileSync(path, "utf8").trimEnd();
}

/** Verify regular, separate-git-dir and linked worktree bindings without invoking Git. */
export function verifyBinding(binding: Binding) {
  if (binding.storageId !== undefined) projectIdSchema.parse(binding.storageId);
  if (binding.owner.scope !== "project") return;
  const { root, commonDir } = binding;
  if (!directory(root)) throw new Error("Missing project");
  if (commonDir === undefined) return;
  const marker = join(root, ".git");
  const target = lstatSync(marker).isDirectory() ? marker : resolve(root, /^gitdir: (.+)$/.exec(pointer(marker))?.[1] ?? "");
  if (target !== commonDir && dirname(target) !== join(commonDir, "worktrees"))
    throw new Error("Changed repository");
  if (!directory(commonDir) || !directory(target)) throw new Error("Missing repository");
  const common = join(target, "commondir");
  const actual = lstatSync(common, { throwIfNoEntry: false }) ? resolve(target, pointer(common)) : target;
  if (actual !== commonDir) throw new Error("Changed repository");
}

export function openLocal(base: string, binding: Binding, name: "knowledge" | "memory" | "pidone") {
  if (!directory(base)) throw new Error("Missing service root");
  let dir = base;
  if (binding.owner.scope !== "global") {
    if (!binding.storageId) return;
    const parent = join(base, "projects");
    dir = join(parent, projectIdSchema.parse(binding.storageId));
    if (!directory(parent) || !directory(dir)) return;
  }
  const file = join(dir, name + ".sqlite");
  const main = lstatSync(file, { throwIfNoEntry: false });
  if (!main) return;
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const info = suffix ? lstatSync(file + suffix, { throwIfNoEntry: false }) : main;
    if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("Invalid database file");
  }
  return new Database(file, { readonly: true, fileMustExist: true, timeout: 10 });
}
