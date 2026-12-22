import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppError } from "../domain/domain.js";
import { git, run } from "../workspace/commands.js";

type Repair = (dir: string, paths: string[], attempt: number, feedback: string) => Promise<void>;

const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const marker = /^(?:<{7,}|={7,}|>{7,}|\|{7,})/m;
const protectedPath = /(^|\/)(?:openspec|migrations?|\.github|\.gitlab|\.git|\.env(?:\..*)?|\.gitattributes|\.gitmodules|\.npmrc|.*\.pem|.*\.key|.*\.lock|pnpm-lock\.yaml|package-lock\.json)(?:\/|$)/i;

function manual(reason: string): never {
  throw new AppError(409, "CONFLICT_MANUAL", reason + "。请人工核对，原候选和目标分支已保留");
}

// Read the actual index stages, never localized Git messages or quoted file names.
async function conflictTree(cwd: string, left: string, right: string, signal: AbortSignal) {
  if (!objectId.test(left) || !objectId.test(right)) manual("需要完整提交标识");
  const outputLimit = 1_000_000;
  const result = await run("git", ["merge-tree", "--write-tree", "-z", "--no-messages", left, right],
    { cwd, signal, env: { GIT_TERMINAL_PROMPT: "0" }, outputLimit });
  const [tree, ...records] = result.output.split("\0");
  if (result.code !== 1 || result.output.length >= outputLimit || !objectId.test(tree) || records.pop() !== "") {
    manual("无法可靠读取冲突记录");
  }
  const files = new Map<string, { mode: string; stages: string }>();
  for (const record of records) {
    const match = /^(100644|100755) [a-f0-9]+ ([123])\t([^\r\n\uFFFD]+)$/.exec(record);
    if (!match) manual("存在非常规文件或无法识别的冲突路径");
    const [, mode, stage, path] = match;
    if (protectedPath.test(path)) manual("受保护路径发生冲突：" + path);
    const file = files.get(path) ?? { mode, stages: "" };
    if (file.mode !== mode) manual("文件权限发生冲突：" + path);
    file.stages += stage;
    files.set(path, file);
  }
  if (!files.size) manual("没有可处理的文件级冲突");
  for (const [path, file] of files) {
    if (!["123", "23"].includes(file.stages)) manual("涉及删除或重命名：" + path);
  }
  return { tree, paths: [...files.keys()] };
}

async function readText(dir: string, path: string) {
  const file = join(dir, path);
  const stats = await lstat(file).catch(() => undefined);
  if (!stats?.isFile() || stats.size > 2_000_000 || await realpath(file) !== file) {
    manual("文件缺失、过大或不是普通文件：" + path);
  }
  const text = await readFile(file, "utf8");
  if (/[\0\uFFFD]/.test(text)) manual("文件不是可安全处理的 UTF-8 文本：" + path);
  return text;
}

// Materialize Git's merge result (including markers) without starting a merge
// on either branch. The service alone stages the approved paths and writes a tree.
export async function resolveConflict(cwd: string, left: string, right: string, repair: Repair, signal: AbortSignal): Promise<string> {
  const { tree, paths } = await conflictTree(cwd, left, right, signal);
  const root = await realpath(await mkdtemp(join(tmpdir(), "devdesk-conflict-")));
  const dir = join(root, "worktree");
  let added = false;
  try {
    signal.throwIfAborted();
    await git(cwd, ["worktree", "add", "--detach", "--no-checkout", dir, left]);
    added = true;
    await git(dir, ["read-tree", "--reset", "-u", tree], signal);
    for (const path of paths) {
      if (!/^<{7,}/m.test(await readText(dir, path))) manual("缺少文本冲突标记：" + path);
    }

    let feedback = "";
    for (let attempt = 1; attempt <= 3; attempt++) {
      signal.throwIfAborted();
      await repair(dir, [...paths], attempt, feedback);
      signal.throwIfAborted();
      if (await git(dir, ["rev-parse", "HEAD"], signal) !== left ||
          await git(dir, ["branch", "--show-current"], signal) ||
          await git(dir, ["write-tree"], signal) !== tree ||
          await git(dir, ["ls-files", "--others", "-z"], signal)) {
        manual("修复期间分支、索引或未跟踪文件发生变化");
      }
      const exclude = paths.map(path => ":(exclude,literal)" + path);
      if (await git(dir, ["diff", "--name-only", "-z", "--", ".", ...exclude], signal)) {
        manual("修改超出冲突文件范围");
      }
      const pending = [];
      for (const path of paths) {
        if (marker.test(await readText(dir, path))) pending.push(path);
      }
      if (pending.length) {
        feedback = "以下文件仍有冲突标记：" + pending.join("、");
        continue;
      }
      await git(dir, ["--literal-pathspecs", "add", "--", ...paths], signal);
      const next = await git(dir, ["write-tree"], signal);
      const changes = await git(dir, ["diff-tree", "-r", "--no-renames", "--name-only", "-z", tree, next], signal, 1_000_000);
      if (changes.length >= 1_000_000 || changes !== paths.join("\0") + "\0" ||
          await git(dir, ["diff-tree", "-r", "--summary", tree, next], signal)) {
        manual("修复结果包含非预期文件或权限变更");
      }
      await git(dir, ["diff-tree", "-r", "--check", tree, next], signal);
      return next;
    }
    return manual("已尝试 3 次，" + feedback);
  } finally {
    try {
      if (added) await git(cwd, ["worktree", "remove", "--force", dir]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}
