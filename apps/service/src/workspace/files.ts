import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { AppError } from "../domain/domain.js";
import type { Proposal } from "../domain/domain.js";

export const digest = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
const maxText = 512 * 1024;
export function within(root: string, path: string) {
  const segments = path.split(/[\\/]/);
  if (!path || isAbsolute(path) || segments.some(segment => !segment || segment === ".." || segment === "." || segment.toLowerCase() === ".git")) {
    throw new AppError(400, "FILE_PATH", "只能访问工作区内的普通文件");
  }
  const rootPath = realpathSync(root);
  const target = resolve(rootPath, path);
  if (!target.startsWith(rootPath + sep)) throw new AppError(400, "FILE_PATH", "文件越过工作区边界");
  return { rootPath, target };
}
export function readText(root: string, file: string) {
  const { rootPath, target } = within(root, file);
  if (realpathSync(target) !== target || !target.startsWith(rootPath + sep)) throw new AppError(400, "FILE_PATH", "不能通过符号链接编辑文件");
  const stat = lstatSync(target);
  if (!stat.isFile() || stat.size > maxText) throw new AppError(422, "FILE_SIZE", "此处只能打开 512 KB 以内的文本文件");
  const bytes = readFileSync(target);
  try {
    if (bytes.includes(0)) throw new Error("binary");
    return { content: new TextDecoder("utf-8", { fatal: true }).decode(bytes), version: digest(bytes), mode: stat.mode };
  } catch { throw new AppError(422, "FILE_ENCODING", "此处只能打开 UTF-8 文本文件"); }
}

export function saveText(root: string, file: string, version: string, content: string) {
  const current = readText(root, file);
  if (current.version !== version) throw new AppError(409, "FILE_CHANGED", "文件已变化。请保留草稿并重新打开后再编辑");
  if (Buffer.byteLength(content) > maxText) throw new AppError(422, "FILE_SIZE", "文件超过 512 KB");
  const { target } = within(root, file);
  const temporary = join(dirname(target), ".agent-devdesk-" + randomUUID() + ".tmp");
  try {
    writeFileSync(temporary, content, { mode: current.mode, flag: "wx" });
    renameSync(temporary, target);
  } finally { rmSync(temporary, { force: true }); }
  return { content, version: digest(content) };
}

export function proposalFiles(root: string, revision: number): Proposal {
  const files: Proposal["files"] = [];
  function visit(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile() && files.length < 100) {
        const file = relative(root, absolute);
        files.push({ path: file.split(sep).join("/"), content: readText(root, file).content });
      } else throw new AppError(422, "SPEC_FILES", "提案包含不受支持的文件或超过文件数量限制");
    }
  }
  visit(root);
  return { revision, files };
}
