import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { createWriteStream, existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { errorMessage } from "./domain/domain.js";
import { Store } from "./storage/store.js";
import { reconcileDeliveries } from "./workflow/delivery.js";
import { Workflow } from "./workflow/workflow.js";
import { initializeAgentProcessEnvironment } from "./engine/agent-environment.js";
import { checkSystemGit } from "./engine/git-executor.js";
import { createApi } from "./http/api.js";
import { TaskAwake } from "./task-awake.js";
import { finished } from "node:stream/promises";
import { listenForUpdates, UpdateGate } from "./update-gate.js";

function processAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    return true;
  }
}

function inspectUnixProcess(pid: number): { ppid: number; command: string } | undefined {
  if (process.platform === "win32") return undefined;
  try {
    const line = execFileSync("/bin/ps", ["-o", "ppid=,command=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const match = line.match(/^(\d+)\s+([\s\S]+)$/);
    if (!match) return undefined;
    return { ppid: Number(match[1]), command: match[2] };
  } catch {
    return undefined;
  }
}

async function waitUntilExited(pid: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return !processAlive(pid);
}

async function processLock(data: string, managed: boolean) {
  const file = join(data, "service.pid");
  try {
    const pid = Number(readFileSync(file, "utf8").trim());
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      rmSync(file, { force: true });
    } else if (!processAlive(pid)) {
      rmSync(file, { force: true });
    } else if (pid !== process.pid) {
      const info = inspectUnixProcess(pid);
      const isDevdeskService = info ? /(?:dist\/server\.js|src\/server\.ts)/.test(info.command) : false;
      if (info && !isDevdeskService) {
        // 系统已将该 PID 复用给其他无关进程，属于陈旧锁文件
        rmSync(file, { force: true });
      } else if (isDevdeskService && (info!.ppid === 1 || managed)) {
        // 残留孤儿服务进程或桌面单实例模式下遗留的旧服务：优雅回收后再接管
        try { process.kill(pid, "SIGTERM"); } catch { /* 已退出 */ }
        if (!(await waitUntilExited(pid, 3000))) {
          try { process.kill(pid, "SIGKILL"); } catch { /* 已退出 */ }
          await waitUntilExited(pid, 1000);
        }
        rmSync(file, { force: true });
      }
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const fd = openSync(file, "wx", 0o600);
  try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); }
  return () => {
    try {
      if (readFileSync(file, "utf8").trim() === String(process.pid)) rmSync(file, { force: true });
    } catch { /* 忽略锁文件已被清理的情况 */ }
  };
}

async function main() {
  const data = resolve(process.env.AGENT_DEVDESK_DATA_DIR || join(homedir(), ".agent-devdesk"));
  const managed = process.env.AGENT_DEVDESK_MANAGED === "1";
  const token = process.env.AGENT_DEVDESK_TOKEN;
  delete process.env.AGENT_DEVDESK_TOKEN;
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const unlock = await processLock(data, managed);
  let store: Store | undefined;
  let log: ReturnType<typeof createWriteStream> | undefined;
  try {
    process.env.PI_CODING_AGENT_DIR = join(data, "engine", "pi");
    const hostPath = initializeAgentProcessEnvironment();
    store = new Store(join(data, "data.sqlite"));
    store.recover();
    await reconcileDeliveries(store);
    const updates = managed ? new UpdateGate() : undefined;
    const workflow = new Workflow(store, data, undefined, updates);
    const logPath = join(data, "service.ndjson");
    if (existsSync(logPath) && statSync(logPath).size > 10_000_000) renameSync(logPath, logPath + ".previous");
    log = createWriteStream(logPath, { flags: "a", mode: 0o600 });
    log.on("error", error => console.error(errorMessage(error)));
    // Ordinary folder discussions and isolated drafts do not depend on the Git executable.
    let gitReady: Promise<void> | undefined;
    const app = createApi(workflow, token, log, () => gitReady ??= checkSystemGit(hostPath).catch(error => {
      gitReady = undefined;
      throw error;
    }));
    const taskAwake = new TaskAwake(message => app.log.warn(message));
    workflow.taskAwake = taskAwake;
    // Warm the catalog without delaying the desktop readiness signal.
    const catalog = store.externalSkills.refresh().catch(() => app.log.warn("全局技能发现未完成，请在设置中刷新"));
    const usageImport = new AbortController();
    let restoredUsage: Promise<void> | undefined;
    let stopping: Promise<void> | undefined;
    const shutdown = () => stopping ??= (async () => {
      updates?.close();
      process.stdin.pause();
      taskAwake.close();
      usageImport.abort();
      try {
        const results = await Promise.allSettled([workflow.close(), app.close(), restoredUsage, catalog]);
        const failure = results.find(result => result.status === "rejected");
        if (failure) throw failure.reason;
      } finally {
        try {
          store?.db.close();
          if (log) {
            log.end();
            await finished(log);
          }
        } finally { unlock(); }
      }
    })();
    const signalShutdown = () => {
      if (stopping) return;
      void shutdown().then(() => {
        // Flush the parent's final protocol acknowledgement before exiting.
        process.stdout.write("", () => process.exit(0));
      }, error => { console.error(errorMessage(error)); process.exit(1); });
    };
    process.once("SIGINT", signalShutdown);
    process.once("SIGTERM", signalShutdown);
    const address = await app.listen({ host: "127.0.0.1", port: Number(process.env.AGENT_DEVDESK_PORT ?? "4311") });
    restoredUsage = store.importModelUsage(data, usageImport.signal).catch(error => {
      if (!usageImport.signal.aborted) app.log.error(error, "读取历史用量失败");
    });
    if (updates) listenForUpdates(updates, process.stdin, process.stdout, signalShutdown);
    console.log(JSON.stringify({ ready: true, port: Number(new URL(address).port), url: address }));
  } catch (error) {
    store?.db.close();
    log?.end();
    unlock();
    throw error;
  }
}

void main().catch(error => { console.error(errorMessage(error)); process.exitCode = 1; process.stdin.pause(); });
