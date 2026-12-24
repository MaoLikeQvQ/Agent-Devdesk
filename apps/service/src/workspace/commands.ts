import { childEnvironment } from "./command-environment.js";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { AppError } from "../domain/domain.js";
import { sensitive } from "../engine/knowledge-events.js";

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

export type CommandObserver = {
  beforeSpawn: () => void;
  onSpawn: (pid: number) => void;
  onExit: (code: number | null) => void;
};

type CommandOptions = {
  observer?: CommandObserver;
  cwd: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv; timeout?: number; onOutput?: (text: string) => void;
  onChunk?: (text: string) => void;
  shell?: boolean; safeLines?: boolean; outputLimit?: number; replaceEnv?: boolean; cleanupGroup?: boolean;
};
export async function run(program: string, args: string[], options: CommandOptions) {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  signal.throwIfAborted();
  options.observer?.beforeSpawn();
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
      // Sending KILL does not prove exit. Give the OS a bounded chance to
      // report it; observers without an exit must leave the attempt unresolved.
      if (options.observer && child.exitCode === null && child.signalCode === null)
        force = setTimeout(() => stopped.reject(signal.reason), 500);
      else stopped.reject(signal.reason);
    }, 1200);
    if (unix && options.cleanupGroup) stopCheck(child, cleanup.signal);
    else if (ownedAtAbort) stopProcess(child);
  };
  const timeout = options.timeout ?? 120_000;
  const timer = setTimeout(() => controller.abort(new AppError(408, "COMMAND_TIMEOUT", "命令运行超时（" + timeout / 1000 + " 秒）")), timeout);
  signal.addEventListener("abort", abort, { once: true });
  const collect = (text: string) => {
    output = (output + text).slice(-outputLimit);
    options.onChunk?.(text);
    options.onOutput?.(text.slice(-20_000));
  };
  for (const pipe of [child.stdout, child.stderr]) {
    if (options.safeLines) safeOutput(pipe, collect, "检查");
    else {
      pipe.setEncoding("utf8");
      pipe.on("data", collect);
    }
  }
  try {
    const closed = new Promise<number | null>((done, reject) => {
      child.once("error", (error: NodeJS.ErrnoException) => {
        if (program === "pnpm" && error.code === "ENOENT" && existsSync(options.cwd)) {
          reject(new AppError(409, "PNPM_NOT_FOUND", "无法启动 pnpm。请确认已安装 pnpm，且服务能在 PATH 中找到它，然后重启工作台并重新验收。"));
        } else reject(error);
      });
      child.once("close", result => done(result));
    });
    // Keep the actual exit separate from the legacy numeric close fallback.
    // A failed spawn (ENOENT, EACCES, ...) has neither a pid nor an exit code.
    if (options.observer && child.pid) {
      child.once("exit", options.observer.onExit);
      options.observer.onSpawn(child.pid);
    }
    const code = await Promise.race([closed, stopped.promise]);
    signal.throwIfAborted();
    return { code: code ?? 1, output, ...(code === null ? { interrupted: true } : {}) };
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

// A preview may itself start Devdesk. Never inherit desktop-managed stdin
// lifecycle, data paths, credentials or Node startup flags.
function previewEnvironment(env: NodeJS.ProcessEnv, port: number) {
  return { ...childEnvironment(env), HOST: "127.0.0.1", PORT: String(port) };
}

// Wait for complete lines before publishing. A credential and its value can
// arrive in separate writes. Discard oversized lines instead of exposing tails.
function safeOutput(stream: NodeJS.ReadableStream, emit: (text: string) => void, source = "预览") {
  let pending = "";
  let privateKey = false;
  let oversized = false;
  const flush = () => {
    const line = stripVTControlCharacters(pending);
    if (/-----BEGIN [^-]*PRIVATE KEY-----/.test(line)) privateKey = true;
    if (oversized) emit(source + "日志过长，已省略该行\n");
    else if (privateKey || sensitive(line)) emit(source + "日志含敏感信息，已省略该行\n");
    else if (line) emit(line + "\n");
    if (/-----END [^-]*PRIVATE KEY-----/.test(line)) privateKey = false;
    pending = "";
    oversized = false;
  };
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    const lines = chunk.split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      if (index) flush();
      if (pending.length + line.length > 20_000) oversized = true;
      if (!oversized) pending += line;
    }
  });
  stream.once("end", flush);
  return flush;
}

export async function preview(command: string, cwd: string, signal: AbortSignal, emit: (text: string) => void,
  env: NodeJS.ProcessEnv = process.env, onRecover?: () => void) {
  const port = await availablePort();
  signal.throwIfAborted();
  const child = spawn(command, {
    cwd, env: previewEnvironment(env, port),
    detached: unix, windowsHide: true, shell: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const url = "http://127.0.0.1:" + port;
  let error: NodeJS.ErrnoException | undefined;
  const abort = () => stopProcess(child);
  child.once("error", value => { error = value; });
  let log = "";
  const flush = [child.stdout, child.stderr].map(stream => safeOutput(stream, text => {
    log = (log + text).slice(-1000);
    emit(text);
  }));
  const failure = (status: number, code: string, message: string) => {
    for (const drain of flush) drain();
    return new AppError(status, code, [message, log.trim()].filter(Boolean).join("\n"));
  };
  signal.addEventListener("abort", abort, { once: true });
  const close = async () => {
    signal.removeEventListener("abort", abort);
    await stopAndWait(child);
    // The shell may exit before a descendant that ignored termination.
    if (unix) stopProcess(child, "SIGKILL");
  };
  try {
    const started = performance.now();
    while (performance.now() - started < 60_000) {
      signal.throwIfAborted();
      if (error) throw failure(409, "PREVIEW_SPAWN", "无法启动预览进程（" + (error.code ?? "未知错误") + "）");
      if (child.exitCode !== null || child.signalCode !== null)
        throw failure(409, "PREVIEW_EXITED", "预览进程提前退出（" + (child.signalCode ?? "退出码 " + child.exitCode) + "）");
      if (onRecover && performance.now() - started >= 3000) {
        onRecover();
        onRecover = undefined;
      }
      try {
        const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(550)]), redirect: "manual" });
        const ready = response.ok || (response.status >= 300 && response.status < 400);
        await response.body?.cancel();
        if (ready) return { url, close, child };
      } catch { signal.throwIfAborted(); }
      await new Promise(done => setTimeout(done, 280));
    }
    signal.throwIfAborted();
    throw failure(408, "PREVIEW_TIMEOUT", "预览在 60 秒内未就绪。请检查启动命令是否监听 HOST 和 PORT 指定的地址");
  } catch (failure) { await close(); throw failure; }
}
