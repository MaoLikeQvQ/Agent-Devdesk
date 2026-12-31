import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { BrowserStep, Task } from "@agent-devdesk/contracts";
import { checkEntries } from "./check-entrypoints.js";
import { desktopPnpmBin } from "../engine/desktop-pnpm.js";
import { previewUrl } from "../verification/browser-origin.js";
import { commandPath, requireCommandPath } from "../workspace/command-environment.js";

type Configuration = Pick<Task, "verification" | "testCommand" | "previewCommand" | "browserSteps">;
type Finding = { kind: "test" | "browser"; code: string; message: string; blocking: boolean };

// Finder's service may predate a local pnpm installation. Refresh its existing
// search policy without mutating the service environment or sourcing profiles.
export function verificationPath(env: NodeJS.ProcessEnv) {
  const path = requireCommandPath(env);
  if (process.platform !== "darwin" || env.AGENT_DEVDESK_MANAGED !== "1") return path;
  const bin = desktopPnpmBin(path.split(delimiter), homedir(), env);
  return bin ? path + delimiter + bin : path;
}

function executable(path: string, name: string) {
  return path.split(delimiter).some(dir => {
    try {
      const file = join(dir, name);
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch { return false; }
  });
}

function invalidStep(step: BrowserStep) {
  if (step.kind === "goto") {
    try { previewUrl(step.value?.trim() || "/", new URL("http://127.0.0.1")); }
    catch { return "跳转地址应使用预览站点内的相对路径"; }
  } else if (!step.selector?.trim()) return "缺少元素定位条件";
  else if (step.kind === "fill" && step.value === undefined) return "缺少填写内容";
  else if ((step.kind === "text" || step.kind === "exactText") && !step.value?.trim()) return "缺少预期文字";
}

export function verificationPreflight(task: Configuration, cwd: string, signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env) {
  signal.throwIfAborted();
  const issues: Finding[] = [];
  const web = task.verification !== "non_application";
  const path = commandPath(env) && verificationPath(env);
  if (!path) issues.push({ kind: task.testCommand ? "test" : "browser", code: "SESSION_CHECK_PATH",
    blocking: true, message: "没有可用的系统命令搜索路径，请检查服务的 PATH。" });

  function inspect(kind: Finding["kind"], command?: string) {
    // Never infer missing programs from shell fragments, fallbacks, or custom wrappers.
    if (!command || !path) return;
    const direct = /^(node|pnpm|npm)(?:[ \t]+[\w./:@=-]+)*$/.exec(command.trim())?.[1];
    const label = kind === "test" ? "项目测试" : "预览";
    if (direct && process.platform !== "win32" && !executable(path, direct)) {
      issues.push({ kind, code: direct === "pnpm" ? "PNPM_NOT_FOUND" : "CHECK_TOOL_MISSING",
        blocking: true, message: label + "需要 " + direct + "，服务 PATH 中没有可执行文件。请核对本机工具安装和服务搜索路径。" });
    }
    if (direct && kind === "test") {
      const entries = checkEntries(cwd, command.trim());
      if (entries) issues.push({ kind, code: entries.nested ? "CHECK_STEP_MISSING" : "CHECK_ENTRY_MISSING",
        blocking: !entries.nested, message: "未找到检查入口：" + entries.missing.join("、") +
          (entries.nested ? "。请先核对是否由前置步骤生成。" : "。请先核对检查配置和文件。") });
    }
    if ((direct === "pnpm" || direct === "npm") && !issues.some(i => i.code === "CHECK_DEPENDENCIES") &&
        existsSync(join(cwd, "package.json")) && !existsSync(join(cwd, "node_modules")) &&
        ["pnpm-lock.yaml", "package-lock.json"].some(file => existsSync(join(cwd, file)))) {
      issues.push({ kind, code: "CHECK_DEPENDENCIES", blocking: false,
        message: "当前目录有锁文件，未发现 node_modules。请核对工作区依赖位置；若确实缺少依赖，在已有授权内按锁文件恢复。" });
    }
  }
  inspect("test", task.testCommand);
  if (web) {
    inspect("browser", task.previewCommand);
    for (const [index, step] of (task.browserSteps ?? []).entries()) {
      const reason = invalidStep(step);
      if (reason) {
        issues.push({ kind: "browser", code: "PREVIEW_STEP_INVALID", blocking: true,
          message: "浏览器第 " + (index + 1) + " 步" + reason + "，请修正验收设置并保留原断言目标。" });
        break;
      }
    }
  }
  return issues;
}
