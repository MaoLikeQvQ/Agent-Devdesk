import { randomUUID } from "node:crypto";
import type { Store } from "../storage/store.js";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { PreviewStatus } from "@agent-devdesk/contracts";
import { AppError, errorMessage } from "../domain/domain.js";
import { git, preview } from "../workspace/commands.js";

type Entry = {
  status: PreviewStatus;
  checkout?: string;
  controller: AbortController;
  done: Promise<void>;
  valid?: () => boolean;
};
type Launch = { key: string; cwd: string; command: string; sha?: string; valid?: () => boolean };

// Do not inherit service credentials or Node startup flags in a project command.
function localEnvironment() {
  const names = ["PATH", "HOME", "USER", "SHELL", "LANG", "TMPDIR", "SystemRoot", "TEMP", "TMP", "USERPROFILE"];
  return Object.fromEntries(names.map(name => [name, process.env[name]]));
}

export class PreviewRuntime {
  private entries = new Map<string, Entry>();
  private grants = new Map<string, string>();

  authorize(key: string, command: string | null) {
    if (command) this.grants.set(key, command);
    else this.grants.delete(key);
    return this.status(key);
  }

  private closing = false;
  constructor(private data: string) {}

  status(key: string): PreviewStatus {
    const mainCommand = this.grants.get(key);
    const status = this.readStatus(key);
    return mainCommand ? { ...status, mainCommand } : status;
  }

  private readStatus(key: string): PreviewStatus {
    const entry = this.entries.get(key);
    if (!entry) return { state: "stopped" };
    if (entry.valid && !entry.valid()) {
      if (!entry.controller.signal.aborted) void this.stop(key);
      return { state: "stopping" };
    }
    return entry.status;
  }

  async assertVersion(key: string, instanceId: string, sha: string, signal: AbortSignal) {
    const entry = this.entries.get(key);
    const live = this.status(key);
    if (!entry?.checkout || !live.url || live.instanceId !== instanceId || live.sha !== sha ||
        await git(entry.checkout, ["rev-parse", "HEAD"], signal) !== sha ||
        await git(entry.checkout, ["status", "--porcelain"], signal) ||
        this.status(key).instanceId !== instanceId) {
      throw new AppError(409, "PREVIEW_CHANGED", "预览实例或候选文件已变更，请重新启动预览");
    }
    return live.url;
  }

  async stop(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.status = { state: "stopping", command: entry.status.command, sha: entry.status.sha };
    entry.controller.abort();
    await entry.done;
    if (this.entries.get(key) === entry) this.entries.delete(key);
  }

  async close() {
    this.closing = true;
    this.grants.clear();
    await Promise.all([...this.entries.keys()].map(key => this.stop(key)));
  }

  async launch(options: Launch, signal: AbortSignal) {
    signal.throwIfAborted();
    this.start(options);
    const entry = this.entries.get(options.key)!;
    try {
      while (entry.status.state === "starting") await delay(100, undefined, { signal });
      signal.throwIfAborted();
      if (entry.status.state !== "running") throw new Error(entry.status.error ?? "预览已停止");
      return entry.status;
    } catch (error) {
      if (signal.aborted && entry === this.entries.get(options.key)) await this.stop(options.key);
      throw error;
    }
  }

  start(options: Launch) {
    const { key, sha, command } = options;
    if (this.closing || !["stopped", "failed"].includes(this.status(key).state)) {
      throw new AppError(409, "PREVIEW_BUSY", "请等待当前操作结束，或先停止正在运行的服务");
    }
    const entry: Entry = {
      status: { state: "starting", command, sha }, valid: options.valid, controller: new AbortController(), done: Promise.resolve(),
    };
    this.entries.set(key, entry);
    const monitor = options.valid ? setInterval(() => this.status(key), 2000) : undefined;
    entry.done = this.run(options, entry).catch(error => {
      entry.status = { state: "failed", command, sha, error: errorMessage(error).slice(-1200) };
    }).finally(() => clearInterval(monitor));
    return entry.status;
  }

  private async run({ cwd, command, sha }: Launch, entry: Entry) {
    const { signal } = entry.controller;
    let checkout: string | undefined;
    let log = "";
    try {
      if (sha) {
        // A private clone keeps even Git metadata and refs separate from the verification worktree.
        checkout = await mkdtemp(join(this.data, "preview-"));
        await git(cwd, ["clone", "--no-hardlinks", "--no-checkout", "--", cwd, checkout], signal);
        await git(checkout, ["-c", "core.hooksPath=/dev/null", "checkout", "--detach", sha], signal);
      }
      if (entry.valid && !entry.valid()) throw new Error("候选提交已更新，请重新打开预览");
      const live = await preview(command, checkout ?? cwd, signal, line => {
        log = (log + line).slice(-1000);
      }, localEnvironment());
      try {
        signal.throwIfAborted();
        entry.checkout = checkout;
        entry.status = { state: "running", instanceId: randomUUID(), url: live.url, command, sha };
        await new Promise<void>(done => {
          if (live.child.exitCode !== null || live.child.signalCode !== null) return done();
          live.child.once("exit", () => done());
          signal.addEventListener("abort", () => done(), { once: true });
        });
        if (!signal.aborted) throw new Error("预览进程已退出");
      } finally {
        await live.close();
      }
    } catch (error) {
      if (!signal.aborted) throw new Error([errorMessage(error), log].filter(Boolean).join("\n"));
    } finally {
      if (checkout) await rm(checkout, { recursive: true, force: true });
    }
  }
}

const runtimes = new WeakMap<Store, PreviewRuntime>();

export function previewRuntime(store: Store, data: string) {
  let runtime = runtimes.get(store);
  if (!runtime) {
    runtime = new PreviewRuntime(data);
    runtimes.set(store, runtime);
  }
  return runtime;
}
