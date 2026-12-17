import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import type { ProjectFolder, ProjectFolderListing } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";

export async function projectFolder(path: string, protectedRoot?: string): Promise<ProjectFolder> {
  const root = await realpath(path);
  if ((protectedRoot && (root === protectedRoot || root.startsWith(protectedRoot + sep))) ||
      root.split(sep).some((part, i, parts) => part === ".agent-devdesk" && parts[i + 1] === "worktrees")) {
    throw new AppError(400, "DIRECTORY_PROTECTED", "不能登记服务数据目录或任务工作树");
  }
  if (!(await stat(root)).isDirectory()) throw new AppError(400, "PROJECT_DIRECTORY", "请选择文件夹");
  return { path: root, name: basename(root) || root };
}

export async function projectFolders(path = homedir(), protectedRoot?: string): Promise<ProjectFolderListing> {
  const folder = await projectFolder(path, protectedRoot);
  const parent = dirname(folder.path);
  const entries = await readdir(folder.path, { withFileTypes: true });
  const folders = await Promise.all(entries.map(async entry => {
    const path = join(folder.path, entry.name);
    if (path === protectedRoot) return undefined;
    if (entry.isDirectory()) return { path, name: entry.name };
    if (!entry.isSymbolicLink()) return undefined;
    try {
      await projectFolder(path, protectedRoot);
      return { path, name: entry.name };
    } catch { /* A broken or inaccessible link cannot be opened. */ }
  }));
  return {
    folder,
    parent: parent === folder.path ? null : parent,
    folders: folders.filter(folder => folder !== undefined).sort((a, b) => a.name.localeCompare(b.name, "zh-CN")),
  };
}
