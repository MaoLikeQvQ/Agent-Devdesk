import { execFileSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { AppError, errorMessage } from "../domain/domain.js";
import type { LocalCommands } from "../local-commands.js";
import { checkProject } from "./session-policy.js";

export type ProcessIdentity = { pid: number; platform: string; bootId?: string; startTime?: string };
export type ProcessReceipt = {
  state: "success" | "failed" | "timeout" | "interrupted" | "stopped";
  exitCode?: number;
  endedAt: number;
};

// macOS ps must render the same start time across locale and time zone changes.
function systemValue(file: string, args: string[]) {
  return execFileSync(file, args, { encoding: "utf8", timeout: 400, killSignal: "SIGKILL",
    env: { LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 4096 }).trim();
}

function bootId() {
  try {
    if (process.platform === "linux") {
      const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      if (id) return id + ":" + readlinkSync("/proc/self/ns/pid");
    }
    if (process.platform === "darwin") return systemValue("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"]);
  } catch { /* unavailable on this host */ }
}

// run() creates a detached group. Verify its leader, not a name or command line.
function startTime(pid: number) {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // comm can contain spaces and parentheses. The suffix starts at field 3;
      // pgrp, session and starttime are fields 5, 6 and 22 respectively.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] !== "Z" && Number(fields[2]) === pid && Number(fields[3]) === pid && /^\d+$/.test(fields[19]))
        return fields[19];
    }
    if (process.platform === "darwin") {
      const [group, status, ...start] = systemValue("/bin/ps", ["-p", String(pid), "-o", "pgid=", "-o", "stat=", "-o", "lstart="]).split(/\s+/);
      if (Number(group) === pid && !status.startsWith("Z") && start.length === 5) return start.join(" ");
    }
  } catch { /* exited, inaccessible, or no trustworthy creation time */ }
}

function absent(pid: number) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

export function processState(identity: ProcessIdentity): "running" | "ended" | "unknown" {
  if (!identity || identity.platform !== process.platform || !Number.isSafeInteger(identity.pid) || identity.pid <= 1 ||
    identity.pid > 0x7fffffff || typeof identity.startTime !== "string" || !identity.startTime ||
    !identity.bootId || identity.bootId !== bootId()) return "unknown";
  const current = startTime(identity.pid);
  if (current) return current === identity.startTime ? "running" : "unknown";
  // A missing leader alone doesn't exclude a still-running child in its group.
  return absent(identity.pid) && absent(-identity.pid) ? "ended" : "unknown";
}

export function savedReceipt(commands: LocalCommands, owner: string, id: string): ProcessReceipt | undefined {
  return commands.checkReceipt(owner, id);
}

type CheckOptions = {
  commands: LocalCommands; owner: string; id: string; root: string; command: string;
  signal: AbortSignal; timeoutMs: number; beforeSpawn: () => void;
  onStart: (identity: ProcessIdentity) => void; onProgress: (at: number) => void;
};

export async function executeCheck(options: CheckOptions): Promise<ProcessReceipt> {
  const { commands, owner, id, root, command, signal, timeoutMs } = options;
  const log = commands.reserveCheck(owner, id, command);
  const persistenceFailure = new AbortController();
  const execution = AbortSignal.any([signal, persistenceFailure.signal]);
  let timer: ReturnType<typeof setInterval> | undefined;
  let started = false;
  let exit: number | null | undefined;
  let state: ProcessReceipt["state"];
  let error: string | undefined;
  try {
    try {
      await checkProject(root, command, "smart", execution, log.append, {
        timeoutMs,
        beforeSpawn: options.beforeSpawn,
        onSpawn(pid) {
          started = true;
          log.started(timeoutMs);
          try {
            options.onStart({ pid, platform: process.platform, startTime: startTime(pid), bootId: bootId() });
            timer = setInterval(() => {
              try {
                log.flush();
                options.onProgress(Date.now());
              } catch { persistenceFailure.abort(); clearInterval(timer); }
            }, 500);
          } catch { persistenceFailure.abort(); }
        },
        onExit(code) { exit = code; },
      });
      // The legacy check receipt maps a signal to 1. Only use the OS exit event.
      state = exit === null ? "interrupted" : exit === 0 ? "success" : "failed";
      if (state === "interrupted") error = "检查进程被中断";
    } catch (failure) {
      if (failure instanceof AppError && failure.code === "COMMAND_TIMEOUT") state = "timeout";
      else if (signal.aborted) state = "stopped";
      else state = "failed";
      error = state === "stopped" ? "检查已停止" : errorMessage(failure);
    }
    if (persistenceFailure.signal.aborted || (started && exit === undefined)) {
      log.flush();
      throw new Error(persistenceFailure.signal.aborted ? "无法记录检查执行状态" : "无法确认检查进程已结束");
    }
    const receipt: ProcessReceipt = { state, endedAt: Date.now() };
    if (typeof exit === "number" && Number.isSafeInteger(exit) && exit >= 0) receipt.exitCode = exit;
    log.finish(receipt, error);
    return receipt;
  } finally {
    clearInterval(timer);
    log.release();
  }
}
