import { spawn } from "node:child_process";

interface Inhibitor {
  once(event: "error", listener: (error: Error) => void): void;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  kill(): boolean;
  unref(): void;
}

// Only inhibit idle system sleep. The display can turn off, and -w releases
// the assertion even if the service exits without running its shutdown hook.
const caffeinate = () => spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], {
  stdio: "ignore", env: {},
});

/** Shared by all projects and both task executors in one service. */
export class TaskAwake {
  private readonly jobs = new Map<AbortSignal, "working" | "waiting">();
  private child?: Inhibitor;
  private closed = false;

  constructor(
    private readonly warn: (message: string) => void,
    private readonly platform = process.platform,
    private readonly launch: () => Inhibitor = caffeinate,
  ) {}

  acquire(signal: AbortSignal) {
    if (this.platform !== "darwin" || this.closed || signal.aborted) return;
    this.jobs.set(signal, "working");
    this.start();
    return () => {
      if (this.jobs.delete(signal)) this.stopIfIdle();
    };
  }

  waitForUser<T>(signal: AbortSignal, answer: Promise<T>, workers?: Promise<unknown>) {
    if (!this.jobs.has(signal)) return answer;
    let pending = true;
    const pause = () => {
      if (!pending || !this.jobs.has(signal)) return;
      this.jobs.set(signal, "waiting");
      this.stopIfIdle();
    };
    // A question can outlive the background Workers or be answered first.
    if (workers) void workers.then(pause, pause);
    else pause();
    return answer.finally(() => {
      pending = false;
      if (!signal.aborted && this.jobs.get(signal) === "waiting") {
        this.jobs.set(signal, "working");
        this.start();
      }
    });
  }

  close() {
    this.closed = true;
    this.jobs.clear();
    this.stopIfIdle();
  }

  private start() {
    if (this.child) return;
    try {
      const child = this.launch();
      this.child = child;
      const lost = (reason: string) => {
        if (this.child !== child) return;
        this.child = undefined;
        this.warn("任务防休眠保护已失效，任务继续执行。caffeinate " + reason);
      };
      child.once("error", error => lost(error.message));
      child.once("exit", (code, signal) => lost("提前退出 " + (signal ?? code)));
      child.unref();
    } catch (error) {
      this.warn("无法开启任务防休眠保护，任务继续执行。" + String(error));
    }
  }

  private stopIfIdle() {
    if (!this.child) return;
    for (const state of this.jobs.values()) if (state === "working") return;
    const child = this.child;
    this.child = undefined;
    try {
      if (!child.kill()) this.warn("无法确认任务防休眠保护已释放。");
    } catch (error) { this.warn("释放任务防休眠保护失败。" + String(error)); }
  }
}
