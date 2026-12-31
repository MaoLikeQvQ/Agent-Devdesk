import { AppError, errorMessage, type Task } from "../domain/domain.js";
import type { Store } from "../storage/store.js";
import { preview, run } from "../workspace/commands.js";
import { verificationPath } from "./verification-preflight.js";
import { sessionCommandTimeout } from "../workspace/session-policy.js";

export { verificationPreflight } from "./verification-preflight.js";

// Only trusted error codes select advice. Raw command output is evidence, never an instruction.
export function checkRecovery(code: string) {
  switch (code) {
    case "COMMAND_TIMEOUT":
      return { code, nextStep: "查看超时前的最后输出，定位耗时步骤。若有分项检查权限，先单独验证该步骤。" };
    case "PREVIEW_SPAWN": case "PREVIEW_EXITED": case "PREVIEW_TIMEOUT":
      return { code, nextStep: "查看预览启动输出，核对启动目录、依赖以及 HOST 和 PORT 配置。" };
    case "PREVIEW_STEP_INVALID":
      return { code, nextStep: "核对提示中的浏览器步骤，修正定位、路径或断言参数，保留原验收目标。" };
    case "CHECK_TOOL_MISSING": case "SESSION_CHECK_PATH": case "PNPM_NOT_FOUND": case "CHECK_START_FAILED": case "VERIFY_DEPENDENCIES_FAILED":
      return { code, nextStep: "检查服务可用的命令路径和项目依赖，修复环境后再验收。" };
    case "CHECK_ENTRY_MISSING":
      return { code, nextStep: "先核对测试入口和脚本文件，补齐后单独验证失败步骤。" };
    case "TEST_FAILED":
      return { code, nextStep: "核对首个报错和退出码，修复对应步骤后再执行检查。" };
    case "BROWSER_FAILED":
      return { code, nextStep: "核对预览启动输出、失败的页面步骤和可用截图，修复后再验收。" };
    default:
      return undefined;
  }
}

// Source checks and formal acceptance have the same time budget. A timeout
// carries diagnostics but never a fabricated exit code or a successful receipt.
export async function projectTest(command: string, cwd: string, signal: AbortSignal,
  onOutput: (text: string) => void, timeout = sessionCommandTimeout) {
  let tail = "";
  try {
    return await run(command, [], {
      cwd, signal, shell: true, timeout, safeLines: true,
      env: { PATH: verificationPath(process.env), AGENT_DEVDESK_MANAGED: undefined, AGENT_DEVDESK_TOKEN: undefined,
        AGENT_DEVDESK_DATA_DIR: undefined, AGENT_DEVDESK_PORT: undefined },
      onChunk: text => { tail = (tail + text).slice(-8000); }, onOutput,
    });
  } catch (error) {
    signal.throwIfAborted();
    const message = [errorMessage(error), tail.trim()].filter(Boolean).join("\n");
    throw new AppError(error instanceof AppError ? error.status : 409,
      error instanceof AppError ? error.code : "CHECK_START_FAILED", message);
  }
}

export async function taskPreview(store: Store, task: Task, cwd: string, signal: AbortSignal,
  redact: (text: string) => string) {
  let retrying = false;
  try {
    return await preview(task.previewCommand!, cwd, signal,
      line => store.event(task.id, "check.preview_output", redact(line)),
      { ...process.env, PATH: verificationPath(process.env) }, () => {
        if (task.workspaceMode !== "shared" || signal.aborted) return;
        retrying = true;
        store.update(task.id, { recoveryState: "retrying" }, "正在等待预览服务就绪，继续检查连接");
      });
  } finally {
    if (retrying) store.update(task.id, { recoveryState: undefined }, "预览连接检查结束");
  }
}
