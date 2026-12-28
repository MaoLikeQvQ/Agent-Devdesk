import { existsSync, realpathSync } from "node:fs";
import { commandPath, requireCommandPath, toolHomes } from "./command-environment.js";
import { join } from "node:path";
import type { FileChange } from "@agent-devdesk/contracts";
import type { EditMode } from "@agent-devdesk/contracts/engine/session-edits.js";
import { AppError } from "../domain/domain.js";
import { findSystemGit } from "../engine/git-executor.js";
import { sensitive } from "../engine/knowledge-events.js";
import { run, type CommandObserver } from "./commands.js";

function component(path: string) {
  const parts = path.split("/").slice(0, -1);
  return parts.slice(0, /^(apps|packages|services|modules)$/.test(parts[0]) ? 2 : 1).join("/");
}

// These are review prompts, never an automatic task split. Use the candidate's net
// patch against the start of this turn, not tool call counts or a repository diff.
export function sessionScope(current: FileChange[], candidate?: FileChange) {
  const paths = current.filter(file => file.path !== candidate?.path);
  if (candidate && (candidate.untracked || candidate.added || candidate.deleted)) paths.push(candidate);
  const files = paths.length;
  const lines = paths.reduce((sum, file) => sum + (file.added ?? 0) + (file.deleted ?? 0), 0);
  const areas = new Set(paths.map(file => component(file.path))).size;
  const broad = (files >= 4 && lines >= 120) || (files >= 10 && lines >= 40) ||
    (areas >= 2 && files >= 3 && lines >= 60);
  return { files, lines, areas, broad };
}

export function editApproval(mode: EditMode, path: string) {
  if (mode === "full") return;
  if (/(^|\/)(?:\.[^/]+|scripts?|migrations?|deploy|infra|auth|security|permissions?|billing|payments?)(?:\/|$|\.)/i.test(path) ||
    /(?:^|\/)(?:AGENTS\.md|package\.json|[^/]*lock(?:\.\w+)?|Dockerfile[^/]*|Makefile|[^/]+\.config\.\w+)$/i.test(path) ||
    /\.(?:sh|cmd|ps1|bat|sql|ya?ml|toml|ini)$/i.test(path))
    return "这项改动可能影响项目配置、权限或执行流程，请核对差异。";
  if (mode === "ask" || (mode === "smart" && !/\.(?:css|scss|less|md|txt)$/i.test(path)))
    return "请确认本次文件修改。";
}

const gitChecks = new Map([
  ["git diff --check", ["diff", "--check", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all"]],
  ["git status --short", ["status", "--short", "--ignore-submodules=all"]],
  ["git status --short --branch", ["status", "--short", "--branch", "--ignore-submodules=all"]],
]);
const script = /^(?:pnpm (?:run )?|npm run )(?:test(?::[a-z0-9_-]+)?|typecheck|lint|build)$/;
export function sessionCommand(command: string, mode: EditMode) {
  const git = gitChecks.get(command);
  if (git) return { git: true, args: [...git], label: command };
  if (command === "npm test" || script.test(command))
    return { git: false, args: command.split(" ").slice(1), label: command };
  if (mode === "full") return { git: false, args: [], label: "自定义命令" };
  throw new AppError(403, "SESSION_COMMAND_DENIED", "当前权限只能运行指定的 Git 检查或项目测试、类型检查、lint 和构建脚本");
}

export const sessionCommandTimeout = 30 * 60_000;

export function needsCommandApproval(mode: EditMode, git: boolean) {
  return mode === "ask" || (mode === "smart" && !git);
}

export function checkEnvironment() {
  return {
    ...toolHomes(process.env), PATH: commandPath(process.env),
    HOME: process.env.HOME, SystemRoot: process.env.SystemRoot, CI: "1", NO_COLOR: "1",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
  };
}

export async function checkProject(root: string, command: string, mode: EditMode, signal: AbortSignal,
  onChunk?: (chunk: string) => void, attempt?: CommandObserver & { timeoutMs: number }) {
  // A structured attempt must never select the full-access shell path.
  if (attempt) mode = "smart";
  const { git, args, label } = sessionCommand(command, mode);
  const env = checkEnvironment();
  // An empty PATH may cause execvp to search the project itself.
  requireCommandPath(env);
  const options = { cwd: root, signal, timeout: attempt?.timeoutMs ?? sessionCommandTimeout,
    outputLimit: 8000, env, replaceEnv: true, cleanupGroup: true };
  let program = command.split(" ")[0];
  if (mode === "full") {
    // A shell is available only after the user selected full access for this
    // conversation. Never persist arbitrary command arguments in the activity log.
    const result = await run(command, [], { ...options, onChunk, shell: true, env: {
      ...toolHomes(process.env), PATH: env.PATH, HOME: env.HOME, SystemRoot: env.SystemRoot, CI: "1", NO_COLOR: "1",
    } });
    return receipt(label, result, git);
  } else if (git) {
    if (!existsSync(join(root, ".git"))) throw new AppError(409, "PROJECT_GIT_REQUIRED", "项目根目录没有 Git 仓库");
    program = findSystemGit(env.PATH);
    // Local clean filters can run arbitrary programs even for status/diff.
    const filters = await run(program, ["config", "--get-regexp", "^filter\\..*\\.(clean|process)$"], options);
    if (filters.interrupted || filters.code !== 1) throw new AppError(403, "SESSION_GIT_FILTER", "仓库存在自定义过滤器或配置不可用，无法安全执行检查");
    args.unshift("-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false");
  } else {
    const manifest = join(root, "package.json");
    if (!existsSync(manifest) || realpathSync(manifest) !== manifest)
      throw new AppError(409, "SESSION_SCRIPT_ROOT", "当前项目根目录缺少有效 package.json");
  }
  const result = await run(program, args, { ...options, onChunk, observer: attempt, shell: false });
  return receipt(label, result, git);
}

function receipt(command: string, result: { code: number; output: string }, git: boolean) {
  return { command, exitCode: result.code, success: result.code === 0,
    output: sensitive(result.output) ? "检查输出可能包含敏感数据，已省略" : result.output,
    ...(git ? {} : { note: "命令产生的变更不在会话快照和撤销范围内。" }) };
}
