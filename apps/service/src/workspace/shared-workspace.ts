import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { AppError } from "../domain/domain.js";
import { digest } from "./files.js";

// The desktop and project runtimes have separate databases in the same service.
// Coordinate their writes by canonical filesystem path, never by project ID.
const writers = new Map<string, WorkspaceWrites>();
function key(root: string, path: string) {
  const target = resolve(root, path);
  return process.platform === "linux" ? target : target.normalize().toLowerCase();
}

export class WorkspaceWrites {
  private readonly held = new Set<string>();
  constructor(private root: string, private database: { readonly open: boolean }) {}

  claim(paths: string[]) {
    const keys = paths.map(path => key(this.root, path));
    if (new Set(keys).size !== paths.length)
      throw new AppError(409, "WORKSPACE_OVERLAP", "分工的写入文件有重叠，请调整范围后再派发");
    for (const target of keys) {
      const owner = writers.get(target);
      if (owner && owner !== this && owner.database.open)
        throw new AppError(409, "WORKSPACE_BUSY", "文件正由其他会话修改，请等该轮结束后重读最新内容");
    }
    for (const target of keys) {
      writers.set(target, this);
      this.held.add(target);
    }
  }

  release() {
    for (const target of this.held) if (writers.get(target) === this) writers.delete(target);
    this.held.clear();
  }
}

function pointer(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096 || realpathSync(file) !== file)
    throw new Error("Invalid Git pointer");
  return readFileSync(file, "utf8").trimEnd();
}

// Bind direct writes to the checkout observed when the user turn began. A
// project without Git is supported as well. Never invoke Git on a UI poll.
export function checkout(root: string) {
  const marker = join(root, ".git");
  const stat = lstatSync(marker, { throwIfNoEntry: false });
  if (!stat) return { identity: "directory", branch: undefined };
  try {
    const gitDir = stat.isDirectory() ? marker : resolve(root, /^gitdir: (.+)$/.exec(pointer(marker))?.[1] ?? "");
    if (gitDir === root || realpathSync(gitDir) !== gitDir) throw new Error();
    const head = pointer(join(gitDir, "HEAD"));
    const branch = /^ref: refs\/heads\/([^\s\x00-\x1f]+)$/.exec(head)?.[1];
    if (!branch && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(head)) throw new Error();
    return { identity: digest(JSON.stringify([gitDir, head])), branch };
  } catch {
    throw new AppError(409, "WORKSPACE_HEAD", "无法核对当前 Git 工作区，请检查仓库状态");
  }
}

export function requireCheckout(root: string, identity: string) {
  if (checkout(root).identity !== identity)
    throw new AppError(409, "WORKSPACE_CHANGED", "项目工作区或分支已切换，请核对后重新开始");
}
