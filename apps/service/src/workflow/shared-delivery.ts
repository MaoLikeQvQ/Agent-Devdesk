import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { AppError, type Task } from "../domain/domain.js";
import type { Store } from "../storage/store.js";
import { sharedChanges } from "../workspace/shared-task.js";
import { within } from "../workspace/files.js";
import { checkTaskBranch } from "./delivery.js";

export const sharedAuthority = "用户已确认当前版本提案，授权在当前项目目录按已批准范围实施和本地验收。目标中此前仅申请提案评审的阶段已经结束，其他业务边界仍然有效。保留已有改动，禁止暂存、提交、切换分支、合入、推送或归档。先用 inspect_workspace 核对分支、提交、工作区和依赖，禁止直接读取 .git。仅当工具列表提供 run_targeted_check 时可分项排查，否则使用已配置的 run_check，分工结束后再检查。命令失败先核对输出和输入，自主修复可处理的问题，禁止原样重复失败调用。超时、启动失败和工具权限限制不能靠用户文字回复解除，保留证据并继续独立事项。仅在必须由用户作出业务选择、提供缺失信息或授权范围外操作时询问。使用 run_check 运行项目检查，run_delivery 验收当前目录快照，再用 submit_delivery 提交报告。引用本轮测试、浏览器和截图证据，不登记 Git 文件或独立预览实例。";

// Hash the index and only the files that differ from it. Never stage files,
// create Git objects, or attribute other changes in this directory to the task.
export async function sharedSnapshot(store: Store, task: Task, signal: AbortSignal) {
  await checkTaskBranch(task, signal);
  const cwd = task.worktree!;
  const list = async (...args: string[]) => (await promisify(execFile)("git", [
    "--no-optional-locks", "ls-files", "-z", ...args,
  ], { cwd, signal, timeout: 30000, maxBuffer: 32 * 1024 * 1024, encoding: "buffer" })).stdout;
  const hash = createHash("sha256").update(JSON.stringify([task.baseSha, task.targetBranch, task.planHash, task.completedTasksHash]));
  hash.update(createHash("sha256").update(await list("--stage")).digest());
  const paths = new TextDecoder("utf-8", { fatal: true }).decode(await list("--modified", "--others", "--exclude-standard"));
  // A task may have changed an ignored file, including a local proposal.
  const files = new Set(paths.split("\0").filter(Boolean));
  for (const file of sharedChanges(store, task)) files.add(file.path);
  for (const path of [...files].sort()) {
    signal.throwIfAborted();
    const { target } = within(cwd, path);
    const stat = await lstat(target).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    hash.update(JSON.stringify([path, stat?.mode]));
    if (!stat) continue;
    if (stat.isSymbolicLink()) hash.update(JSON.stringify(await readlink(target)));
    else {
      if (!stat.isFile() || await realpath(target) !== target)
        throw new AppError(409, "WORKSPACE_FILE", "无法核对工作区文件 " + path);
      const content = createHash("sha256");
      for await (const chunk of createReadStream(target, { signal })) content.update(chunk);
      hash.update(content.digest());
    }
  }
  await checkTaskBranch(task, signal);
  return hash.digest("hex");
}

export async function assertSharedSnapshot(store: Store, task: Task, signal: AbortSignal) {
  if (!task.candidateSha || await sharedSnapshot(store, task, signal) !== task.candidateSha)
    throw new AppError(409, "VERIFIED_VERSION_CHANGED", "共享目录或暂存内容已变化，请核对改动并重新验收");
}
