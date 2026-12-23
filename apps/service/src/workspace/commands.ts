import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { AppError } from "../domain/domain.js";

const require = createRequire(import.meta.url);
const unix = process.platform !== "win32";

export function stopProcess(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
  if (!child.pid) return;
  try { if (unix) process.kill(-child.pid, signal); else child.kill(signal); } catch { /* process already exited */ }
}
export async function stopAndWait(child: ChildProcess) {
  const closed = new Promise<void>(done => {
    if (child.exitCode !== null || child.signalCode !== null) done();
    else child.once("close", () => done());
  });
  stopProcess(child);
  const force = setTimeout(() => stopProcess(child, "SIGKILL"), 2000);
  const timeout = setTimeout(() => stopProcess(child, "SIGKILL"), 3500);
  let release: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([closed, new Promise<void>(done => { release = setTimeout(done, 4000); })]);
  } finally { clearTimeout(force); clearTimeout(timeout); clearTimeout(release); }
}
// pnpm and test runners can create fresh process groups that inherit our pipes.
// Inspect only numeric ownership, before TERM reparents the children. Never
// signal a foreign group or look up an old PID once the leader has exited.
function stopCheck(child: ChildProcess, signal: AbortSignal) {
  const root = child.pid;
  if (!root || child.exitCode !== null || child.signalCode !== null) return;
  execFile("/bin/ps", ["-axo", "pid=,ppid=,pgid="], {
    timeout: 300, killSignal: "SIGKILL", signal, maxBuffer: 2 * 1024 * 1024,
  }, (error, stdout) => {
    if (signal.aborted || child.exitCode !== null || child.signalCode !== null) return;
    if (!error) {
      const children = new Map<number, number[]>();
      const groups = new Map<number, number>();
      for (const line of stdout.trim().split("\n")) {
        const [pid, parent, group] = line.trim().split(/\s+/).map(Number);
        if (!(pid > 1 && parent > 0 && group > 0)) continue;
        groups.set(pid, group);
        const list = children.get(parent) ?? [];
        list.push(pid);
        children.set(parent, list);
      }
      if (groups.get(root) === root && children.get(process.pid)?.includes(root)) {
        const tree = new Set([root]);
        for (const pid of tree) for (const next of children.get(pid) ?? []) tree.add(next);
        for (const pid of [...tree].reverse()) {
          if (groups.get(pid) === root) continue;
          try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
        }
      }
    }
    stopProcess(child);
  });
}

type CommandOptions = {
  cwd: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv; timeout?: number; onOutput?: (text: string) => void;
  onChunk?: (text: string) => void;
  shell?: boolean; outputLimit?: number; replaceEnv?: boolean; cleanupGroup?: boolean;
};
export async function run(program: string, args: string[], options: CommandOptions) {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  signal.throwIfAborted();
  const child = spawn(program, args, {
    cwd: options.cwd, env: options.replaceEnv ? options.env ?? {} : { ...process.env, ...options.env }, shell: options.shell,
    detached: unix, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const outputLimit = options.outputLimit ?? 100_000;
  let output = "";
  let force: ReturnType<typeof setTimeout> | undefined;
  const cleanup = new AbortController();
  const stopped = Promise.withResolvers<never>();
  let ownedAtAbort = false;
  const abort = () => {
    ownedAtAbort = child.exitCode === null && child.signalCode === null;
    // `close` waits for EOF on *all* inherited writers, even after `exit`.
    // Bound the wait independently of process discovery and signal delivery.
    force = setTimeout(() => {
      if (ownedAtAbort) stopProcess(child, "SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      stopped.reject(signal.reason);
    }, 1200);
    if (unix && options.cleanupGroup) stopCheck(child, cleanup.signal);
    else if (ownedAtAbort) stopProcess(child);
  };
  const timeout = options.timeout ?? 120_000;
  const timer = setTimeout(() => controller.abort(new AppError(408, "COMMAND_TIMEOUT", "命令运行超时（" + timeout / 1000 + " 秒）")), timeout);
  signal.addEventListener("abort", abort, { once: true });
  for (const pipe of [child.stdout, child.stderr]) {
    pipe.setEncoding("utf8");
    pipe.on("data", (text: string) => {
      output = (output + text).slice(-outputLimit);
      options.onChunk?.(text);
      options.onOutput?.(text.slice(-20_000));
    });
  }
  try {
    const closed = new Promise<number>((done, reject) => {
      child.once("error", (error: NodeJS.ErrnoException) => {
        if (program === "pnpm" && error.code === "ENOENT" && existsSync(options.cwd)) {
          reject(new AppError(409, "PNPM_NOT_FOUND", "无法启动 pnpm。请确认已安装 pnpm，且服务能在 PATH 中找到它，然后重启工作台并重新验收。"));
        } else reject(error);
      });
      child.once("close", result => done(result ?? 1));
    });
    const code = await Promise.race([closed, stopped.promise]);
    signal.throwIfAborted();
    return { code, output };
  } finally {
    clearTimeout(timer);
    clearTimeout(force);
    cleanup.abort();
    signal.removeEventListener("abort", abort);
    if (signal.aborted ? ownedAtAbort : unix && options.cleanupGroup) stopProcess(child, "SIGKILL");
  }
}

export async function git(cwd: string, args: string[], signal?: AbortSignal, outputLimit?: number) {
  const result = await run("git", args, { cwd, signal, env: { GIT_TERMINAL_PROMPT: "0" }, outputLimit });
  if (result.code) throw new AppError(409, "GIT_FAILED", (result.output.trim() || "Git 操作失败").slice(-3500));
  return result.output.replace(/\r?\n$/, "");
}

export async function openSpec(cwd: string, args: string[], signal?: AbortSignal) {
  const entry = resolve(dirname(require.resolve("@fission-ai/openspec")), "../bin/openspec.js");
  if (!existsSync(entry)) throw new AppError(500, "SPEC_CLI_MISSING", "未找到应用随附的 OpenSpec CLI");
  const result = await run(process.execPath, [entry, ...args], {
    cwd, signal, env: { OPENSPEC_TELEMETRY: "0", CI: "1", NO_COLOR: "1" },
  });
  if (result.code) throw new AppError(409, "SPEC_FAILED", result.output.trim().slice(-4000) || "OpenSpec 操作失败");
  return result.output;
}

function availablePort(): Promise<number> {
  return new Promise((done, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = address && typeof address === "object" ? address.port : 0;
      probe.close(error => error ? reject(error) : done(port));
    });
  });
}

export async function preview(command: string, cwd: string, signal: AbortSignal, emit: (text: string) => void, env: NodeJS.ProcessEnv = process.env) {
  const port = await availablePort();
  signal.throwIfAborted();
  const child = spawn(command, {
    cwd, env: { ...env, HOST: "127.0.0.1", PORT: String(port) },
    detached: unix, windowsHide: true, shell: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const url = "http://127.0.0.1:" + port;
  let error: Error | undefined;
  const abort = () => stopProcess(child);
  child.once("error", value => { error = value; });
  child.stdout.on("data", (data: Buffer) => emit(data.toString("utf8").slice(-20_000)));
  child.stderr.on("data", (data: Buffer) => emit(data.toString("utf8").slice(-20_000)));
  signal.addEventListener("abort", abort, { once: true });
  const close = async () => {
    signal.removeEventListener("abort", abort);
    await stopAndWait(child);
    // The shell may exit before a descendant that ignored termination.
    if (unix) stopProcess(child, "SIGKILL");
  };
  try {
    for (let attempt = 0; attempt < 50; attempt++) {
      signal.throwIfAborted();
      if (error) throw error;
      if (child.exitCode !== null || child.signalCode !== null) throw new AppError(409, "PREVIEW_EXITED", "预览进程提前退出，请检查启动日志");
      try {
        const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(550)]), redirect: "manual" });
        const ready = response.ok || (response.status >= 300 && response.status < 400);
        await response.body?.cancel();
        if (ready) return { url, close, child };
      } catch { signal.throwIfAborted(); }
      await new Promise(done => setTimeout(done, 280));
    }
    throw new AppError(408, "PREVIEW_TIMEOUT", "预览未在指定本机端口就绪。启动命令需读取 HOST 和 PORT");
  } catch (failure) { await close(); throw failure; }
}
