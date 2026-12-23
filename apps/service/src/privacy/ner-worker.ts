import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";

function launch() {
  const built = basename(import.meta.dirname) === "dist";
  const root = join(import.meta.dirname, built ? ".." : "../..");
  const packaged = join(root, "dist/privacy-ner/privacy-ner");
  const frozen = built && existsSync(packaged);
  const executable = frozen ? packaged : join(root, ".privacy-venv/bin/python");
  const args = frozen ? [] : ["-I", join(import.meta.dirname, "spacy_ner.py")];
  // No prompt in argv, inherited provider secrets, or raw Python diagnostics in logs.
  const child = spawn(executable, args, {
    cwd: root, stdio: ["pipe", "pipe", "ignore"],
    env: { LANG: "en_US.UTF-8", OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1" },
  });
  const lines = createInterface({ input: child.stdout });
  const stopped = new AbortController();
  const stop = () => {
    if (stopped.signal.aborted) return;
    stopped.abort();
    lines.close();
    child.kill("SIGKILL");
  };
  child.on("error", stop);
  child.on("exit", stop);
  child.stdin.on("error", stop);
  lines.on("error", stop);
  lines.on("close", stop);
  return {
    stop, stopped: stopped.signal,
    async predict(text: string, signal: AbortSignal): Promise<unknown> {
      const response = once(lines, "line", { signal: AbortSignal.any([signal, stopped.signal]) });
      child.stdin.write(JSON.stringify(text) + "\n");
      const [line] = await response;
      return JSON.parse(line);
    },
  };
}

// A single lazy process per service. Only one request can own the pipe at a
// time. Discard it on interruption so a late reply can never cross sessions.
export class NerWorker {
  private worker?: ReturnType<typeof launch>;
  private tail = Promise.resolve();
  private pending = 0;
  private idle?: NodeJS.Timeout;
  private closed = false;

  async predict(text: string, cancel?: AbortSignal) {
    if (this.closed || this.pending >= 8) throw new Error("Privacy worker unavailable");
    const deadline = AbortSignal.timeout(75_000);
    const signal = cancel ? AbortSignal.any([deadline, cancel]) : deadline;
    this.pending++;
    const request = this.tail.then(async () => {
      signal.throwIfAborted();
      if (this.closed) throw new Error("Privacy worker closed");
      clearTimeout(this.idle);
      if (!this.worker || this.worker.stopped.aborted) this.worker = launch();
      try {
        const result = await this.worker.predict(text, signal);
        this.idle = setTimeout(this.worker.stop, 60_000).unref();
        return result;
      } catch (error) {
        this.worker.stop();
        throw error;
      }
    });
    this.tail = request.then(() => {}, () => {});
    try { return await request; }
    finally { this.pending--; }
  }

  close() {
    this.closed = true;
    clearTimeout(this.idle);
    this.worker?.stop();
  }
}
