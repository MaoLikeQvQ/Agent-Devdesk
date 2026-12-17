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

function processLock(data: string) {
  const file = join(data, "service.pid");
  try {
    const pid = Number(readFileSync(file, "utf8"));
    if (Number.isSafeInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        rmSync(file, { force: true });
      }
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const fd = openSync(file, "wx", 0o600);
  try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); }
  return () => { if (readFileSync(file, "utf8") === String(process.pid)) rmSync(file, { force: true }); };
}

async function main() {
  const data = resolve(process.env.AGENT_DEVDESK_DATA_DIR || join(homedir(), ".agent-devdesk"));
  const managed = process.env.AGENT_DEVDESK_MANAGED === "1";
  const token = process.env.AGENT_DEVDESK_TOKEN;
  delete process.env.AGENT_DEVDESK_TOKEN;
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const unlock = processLock(data);
  let store: Store | undefined;
  let log: ReturnType<typeof createWriteStream> | undefined;
  try {
    process.env.PI_CODING_AGENT_DIR = join(data, "engine", "pi");
    const hostPath = initializeAgentProcessEnvironment();
    store = new Store(join(data, "data.sqlite"));
    store.recover();
    await reconcileDeliveries(store);
    const workflow = new Workflow(store, data);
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
    // Warm the catalog without delaying the desktop readiness signal.
    void store.externalSkills.refresh().catch(() => app.log.warn("全局技能发现未完成，请在设置中刷新"));
    const usageImport = new AbortController();
    let restoredUsage: Promise<void> | undefined;
    let stopping: Promise<void> | undefined;
    const shutdown = () => stopping ??= (async () => {
      usageImport.abort();
      try { await Promise.all([workflow.close(), app.close(), restoredUsage]); }
      finally {
        store?.db.close();
        log?.end();
        unlock();
        process.stdin.pause();
      }
    })();
    const signalShutdown = () => { void shutdown().then(() => process.exit(0), error => { console.error(errorMessage(error)); process.exit(1); }); };
    process.once("SIGINT", signalShutdown);
    process.once("SIGTERM", signalShutdown);
    if (managed) {
      process.stdin.resume();
      process.stdin.once("end", signalShutdown);
    }
    const address = await app.listen({ host: "127.0.0.1", port: Number(process.env.AGENT_DEVDESK_PORT ?? "4311") });
    restoredUsage = store.importModelUsage(data, usageImport.signal).catch(error => {
      if (!usageImport.signal.aborted) app.log.error(error, "读取历史用量失败");
    });
    console.log(JSON.stringify({ ready: true, port: Number(new URL(address).port), url: address }));
  } catch (error) {
    store?.db.close();
    log?.end();
    unlock();
    throw error;
  }
}

void main().catch(error => { console.error(errorMessage(error)); process.exitCode = 1; process.stdin.pause(); });
