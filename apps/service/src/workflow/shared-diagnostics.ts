import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { EditMode } from "@agent-devdesk/contracts/engine/session-edits.js";
import { Type } from "typebox";
import { z } from "zod";
import { AppError, errorMessage, type Task } from "../domain/domain.js";
import { findSystemGit } from "../engine/git-executor.js";
import { sensitive } from "../engine/knowledge-events.js";
import { safeEvidencePath } from "../engine/shared-board.js";
import { toolResult } from "../previews/tools.js";
import { checkInputs } from "../workspace/check-inputs.js";
import { run } from "../workspace/commands.js";
import { digest, readText } from "../workspace/files.js";
import { checkEnvironment, needsCommandApproval, sessionCommandTimeout } from "../workspace/session-policy.js";
import { checkTaskBranch } from "./delivery.js";
import { checkout } from "../workspace/shared-workspace.js";

type CachedDiagnostic = { fingerprint: string; completedAt: string; elapsedMs: number };
type Options = {
  editMode: () => EditMode;
  redact: (text: string) => string;
  assertIdle: () => void;
  changedPaths?: () => string[];
  snapshot?: () => Promise<string>;
  latest?: (check: string) => CachedDiagnostic | undefined;
  started?: (check: string) => void;
  record?: (details: {
    check: string; file?: string; phase: "diagnostic"; success: boolean;
    exitCode: number | null; elapsedMs: number; output: string;
  }, fingerprint?: string) => void;
};
const exec = promisify(execFile);
const checks = ["typecheck", "test:web", "test-file", "test:update-release", "cargo-check", "cargo-test"] as const;
const target = z.strictObject({
  check: z.enum(checks),
  cache: z.enum(["reuse", "resume", "refresh"]).optional(),
  file: z.string().max(300).regex(/^apps\/(?:service\/tests?|web\/test)\/(?:[\w-]+\/)*[\w.-]+\.test\.ts$/).optional(),
});

function installed(path: string) {
  try { accessSync(path, constants.X_OK); return true; } catch { return false; }
}

async function inspect(root: string, task: Task, signal: AbortSignal, redact: Options["redact"]) {
  const env = { ...checkEnvironment(), GIT_NO_LAZY_FETCH: "1" };
  const git = findSystemGit(env.PATH);
  const options = { cwd: root, env, signal, timeout: 15_000, maxBuffer: 2_000_000 };
  // Git status may run configured filters while refreshing local file metadata.
  const filters = await run(git, ["config", "--get-regexp", "^filter\\..*\\.(clean|process)$"],
    { ...options, replaceEnv: true, outputLimit: 1 });
  if (filters.interrupted || filters.code !== 1) throw new Error("仓库存在自定义过滤器或配置不可用，无法安全检查 Git 状态");
  const { stdout } = await exec(git, ["--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false",
    "-c", "core.untrackedCache=false", "status", "--porcelain=v2", "--branch", "--no-renames",
    "--ignore-submodules=all", "--untracked-files=all", "-z"], options).catch(() => {
      signal.throwIfAborted();
      throw new Error("无法安全读取 Git 状态，请检查仓库配置或文件列表大小");
    });
  const staged: string[] = [], unstaged: string[] = [], untracked: string[] = [], conflicts: string[] = [];
  let branch = "", head = "", omitted = 0, remaining = 16_000;
  for (const row of stdout.split("\0")) {
    if (row.startsWith("# branch.head ")) branch = row.slice(14);
    if (row.startsWith("# branch.oid ")) head = row.slice(13);
    if (!row || row.startsWith("#")) continue;
    const path = row.split(" ").slice(row.startsWith("? ") ? 1 : row.startsWith("u ") ? 10 : 8).join(" ");
    if (!path || !safeEvidencePath(path) || path.length > remaining) { omitted++; continue; }
    remaining -= path.length;
    const name = redact(path);
    if (row.startsWith("? ")) untracked.push(name);
    else if (row.startsWith("u ")) conflicts.push(name);
    else {
      if (row[2] !== ".") staged.push(name);
      if (row[3] !== ".") unstaged.push(name);
    }
  }
  return {
    branch: redact(branch), head, expectedBranch: redact(task.targetBranch ?? ""), expectedHead: task.baseSha,
    matchesBase: branch === task.targetBranch && head === task.baseSha, staged, unstaged, untracked, conflicts, omitted,
    environment: {
      node: process.version, pnpm: env.PATH.split(delimiter).some(dir => dir && installed(join(dir, "pnpm"))),
      manifest: existsSync(join(root, "package.json")), dependencies: existsSync(join(root, "node_modules")),
      tsx: installed(join(root, "apps/service/node_modules/.bin/tsx")),
      vite: installed(join(root, "apps/web/node_modules/.bin/vite")),
    },
  };
}

function command(root: string, { check, file }: z.infer<typeof target>) {
  if (check !== "test-file") {
    if (file) throw new Error("只有 test-file 可指定文件");
    if (check === "cargo-check" || check === "cargo-test") {
      const directory = "apps/desktop/src-tauri";
      readText(root, directory + "/Cargo.toml");
      readText(root, directory + "/Cargo.lock");
      return { cwd: join(root, directory), program: "cargo", args: [check === "cargo-check" ? "check" : "test", "--locked"] };
    }
    const manifest = JSON.parse(readText(root, "package.json").content);
    if (typeof manifest.scripts?.[check] !== "string") throw new Error("项目未声明该检查脚本");
    return { cwd: root, program: "pnpm", args: [check] };
  }
  if (!file) throw new Error("请填写测试文件相对路径");
  readText(root, file);
  const cwd = join(root, "apps/service");
  if (realpathSync(cwd) !== cwd) throw new Error("无法核对测试目录");
  const args = file.startsWith("apps/service/tests/")
    ? ["node_modules/vitest/vitest.mjs", "run", join(root, file)]
    : ["--import", "tsx", "--test", join(root, file)];
  return { cwd, program: process.execPath, args };
}

// Consider only this goal's edits. Git status also includes other tasks and user changes.
function suggestedChecks(root: string, paths: string[], redact: Options["redact"]) {
  const files = [...new Set(paths)].filter(path => safeEvidencePath(path) && redact(path) === path);
  const candidates: z.infer<typeof target>[] = [];
  if (files.some(path => path.startsWith("apps/desktop/src-tauri/"))) candidates.push({ check: "cargo-check" });
  if (files.some(path => /^scripts\/(?:update-release(?:\.test)?|desktop-version)\.mjs$/.test(path)))
    candidates.push({ check: "test:update-release" });

  // Prefer edited tests, then look for a matching source basename without scanning the tree.
  const tests = new Set(files.filter(path => path.endsWith(".test.ts")));
  for (const path of files) {
    const match = /^apps\/(service|web)\/src\/(?:[\w-]+\/)*([\w.-]+)\.tsx?$/.exec(path);
    if (!match) continue;
    const [, app, name] = match;
    tests.add(`apps/${app}/test/${name}.test.ts`);
    if (app === "service") tests.add(`apps/service/tests/${name}.test.ts`);
  }
  for (const file of tests) {
    if (target.shape.file.safeParse(file).success && safeEvidencePath(file) && redact(file) === file)
      candidates.push({ check: "test-file", file });
  }
  const suggestions: typeof candidates = [];
  for (const input of candidates.slice(0, 64)) {
    try {
      command(root, input);
    } catch {
      // Missing, unsafe or unreadable entries must not prevent workspace inspection.
      continue;
    }
    suggestions.push(input);
    if (suggestions.length === 8) break;
  }
  return suggestions;
}

export function sharedDiagnostics(task: Task, signal: AbortSignal, options: Options): ToolDefinition[] {
  if (task.workspaceMode !== "shared" || !task.worktree) return [];
  const root = task.worktree;
  const allowTargeted = !needsCommandApproval(options.editMode(), false);
  function guard() {
    signal.throwIfAborted();
    options.assertIdle();
    if (realpathSync(root) !== root || checkout(root).identity === "directory") throw new Error("原项目目录或 Git 工作区已变化");
  }
  function requirePermission() {
    guard();
    if (needsCommandApproval(options.editMode(), false)) throw new Error("当前会话未授权额外脚本，请使用 run_check 执行已配置检查");
  }
  // Local to this TaskLead turn. Retain no tool output or reusable delivery evidence.
  const previous = new Map<string, CachedDiagnostic>();
  const cacheable = (check: string) => check === "typecheck" || check === "test:web";
  async function fingerprint(input: z.infer<typeof target>) {
    // The pnpm input observer does not identify Cargo, signing tools or standalone test runners.
    if (!input.cache || !options.snapshot || !cacheable(input.check)) return;
    try {
      const kind = input.check === "typecheck" ? "typecheck" : "test";
      const inputs = await checkInputs(root, [kind]);
      if (!inputs.digests[kind] || inputs.commit !== task.baseSha) return;
      const snapshot = await options.snapshot();
      if (snapshot) return digest(JSON.stringify(["shared-diagnostic-v1", task.projectId, task.id,
        task.goalVersion ?? 1, task.revision, task.planHash, task.targetBranch, task.baseSha,
        options.editMode(), input.check, inputs, snapshot]));
    } catch {
      signal.throwIfAborted();
      // Uncertain inputs disable reuse without blocking a fresh diagnostic.
    }
  }
  const tools: ToolDefinition[] = [{
    name: "inspect_workspace", label: "检查共享工作区",
    description: "只读核对 Git 分支、提交、暂存、未暂存、未跟踪文件、冲突和本地依赖。返回整个工作区状态，不能据此认定改动归属。授权时可从 suggestedChecks 选择本任务相关的 run_targeted_check 参数，建议尚未执行。",
    parameters: Type.Object({}, { additionalProperties: false }),
    execute: async (_, params) => {
      z.strictObject({}).parse(params);
      guard();
      const details = await inspect(root, task, signal, options.redact);
      guard();
      if (allowTargeted && details.matchesBase && options.changedPaths && !needsCommandApproval(options.editMode(), false))
        return toolResult({ ...details, suggestedChecks: suggestedChecks(root, options.changedPaths(), options.redact) });
      return toolResult(details);
    },
  }];
  if (!allowTargeted) return tools;
  tools.push({
    name: "run_targeted_check", label: "运行定向检查", executionMode: "sequential",
    description: "完全访问模式下运行根脚本 typecheck、test:web、test:update-release，桌面 Rust 的 cargo-check、cargo-test（--locked），或单个 test-file。file 须为 apps/service/test、apps/service/tests、apps/web/test 下的 .test.ts 相对路径。默认每次执行。可重复的 typecheck、test:web 从首次起传 cache=reuse 仅本轮复用，resume 可跨轮保存和复用本任务相同输入的最近成功结果，refresh 强制重跑并更新。仅供诊断，不签发交付凭据。",
    parameters: Type.Object({
      check: Type.Union(checks.map(check => Type.Literal(check))),
      cache: Type.Optional(Type.Union([Type.Literal("reuse"), Type.Literal("resume"), Type.Literal("refresh")])),
      file: Type.Optional(Type.String({ maxLength: 300 })),
    }, { additionalProperties: false }),
    execute: async (_, params) => {
      const input = target.parse(params);
      requirePermission();
      await checkTaskBranch(task, signal);
      requirePermission();
      const local = previous.get(input.check);
      previous.delete(input.check);
      const before = await fingerprint(input);
      if (input.cache) await checkTaskBranch(task, signal);
      requirePermission();
      const { program, args, cwd } = command(root, input);
      const cached = input.cache === "resume" && before ? options.latest?.(input.check)
        : input.cache === "reuse" ? local : undefined;
      if (before && cached?.fingerprint === before) {
        if (local) previous.set(input.check, local);
        return toolResult({
          check: input.check, phase: "diagnostic", success: true, reused: true,
          sourceCompletedAt: cached.completedAt, sourceElapsedMs: cached.elapsedMs,
          output: "复用已通过的定向检查，本次未执行命令，不作为验收凭据。",
        });
      }
      const env = checkEnvironment();
      if (!env.PATH) throw new Error("未找到系统命令搜索路径");
      // A cancellation or crash must also supersede any earlier reusable success.
      if (cacheable(input.check)) options.started?.(input.check);
      const started = Date.now();
      let output = "", exitCode: number | null = null;
      try {
        const result = await run(program, args, {
          cwd, env, replaceEnv: true, signal, shell: false, cleanupGroup: true, timeout: sessionCommandTimeout,
          outputLimit: 8000, onChunk: text => { output = (output + text).slice(-8000); },
        });
        exitCode = result.code;
      } catch (error) {
        signal.throwIfAborted();
        output += "\n" + (error instanceof AppError ? error.code + " " : "") + errorMessage(error);
      }
      requirePermission();
      const details = {
        check: input.check, file: input.file && options.redact(input.file), phase: "diagnostic" as const,
        success: exitCode === 0, exitCode, elapsedMs: Date.now() - started,
        output: sensitive(output) ? "检查输出可能包含敏感数据，已省略" : options.redact(output).slice(-8000),
      };
      if (before && details.success) {
        const completedAt = new Date().toISOString();
        const after = await fingerprint(input);
        await checkTaskBranch(task, signal);
        requirePermission();
        if (before === after) previous.set(input.check, { fingerprint: before, completedAt, elapsedMs: details.elapsedMs });
      }
      const persist = input.cache === "resume" || input.cache === "refresh";
      options.record?.(details, persist ? previous.get(input.check)?.fingerprint : undefined);
      return toolResult(details);
    },
  });
  return tools;
}
