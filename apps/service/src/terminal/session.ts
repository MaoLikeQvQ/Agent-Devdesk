import type { IPty } from "node-pty";
import type { TerminalControl, TerminalOutput, TerminalScope } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import { stopTerminal } from "./backend.js";

const highWater = 256 * 1024;
const readSize = 64 * 1024;
const stopped = () => new AppError(410, "TERMINAL_CLOSED", "终端已关闭，请重新打开");

/** One bounded, acknowledged output stream per PTY. The next HTTP read is also
 * its heartbeat, so a lost window cannot leave an unattended shell forever. */
export class TerminalSession {
  private buffer = "";
  private offset = 0;
  private sent = 0;
  private sequence = 0;
  private paused = false;
  private wake?: () => void;
  private exit?: TerminalOutput["exit"];
  private readonly exited = Promise.withResolvers<void>();
  private closing?: Promise<void>;
  lastSeen = Date.now();

  constructor(
    readonly scope: TerminalScope,
    private readonly pty: IPty,
    private readonly check: () => void,
  ) {
    pty.onData(data => {
      if (this.closing) return;
      this.buffer += data;
      if (!this.paused && this.buffer.length >= highWater) {
        this.paused = true;
        pty.pause();
      }
      this.wake?.();
    });
    pty.onExit(exit => {
      this.exit = exit;
      this.exited.resolve();
      this.wake?.();
    });
  }

  private touch() {
    if (this.closing) throw stopped();
    this.lastSeen = Date.now();
    this.check();
  }

  control({ sequence, size, data }: TerminalControl) {
    this.touch();
    if (this.exit) throw stopped();
    if (sequence !== this.sequence + 1)
      throw new AppError(409, "TERMINAL_SEQUENCE", "终端输入顺序发生变化，未重复执行指令");
    this.sequence = sequence;
    if (size) this.pty.resize(size.cols, size.rows);
    if (data) this.pty.write(data);
  }

  async read(cursor: number, signal: AbortSignal, background = false): Promise<TerminalOutput> {
    this.touch();
    if (this.wake || cursor !== this.sent)
      throw new AppError(409, "TERMINAL_CURSOR", "终端输出位置已变化，请重新打开");
    this.buffer = this.buffer.slice(cursor - this.offset);
    this.offset = cursor;
    if (this.paused && !this.exit && this.buffer.length < highWater / 2) {
      this.paused = false;
      this.pty.resume();
    }
    if (!this.buffer && !this.exit && !background) {
      signal.throwIfAborted();
      const wait = Promise.withResolvers<void>();
      const wake = () => wait.resolve();
      this.wake = wake;
      const timer = setTimeout(wake, 3_000);
      signal.addEventListener("abort", wake, { once: true });
      try { await wait.promise; }
      finally {
        clearTimeout(timer);
        this.wake = undefined;
        signal.removeEventListener("abort", wake);
      }
      signal.throwIfAborted();
      this.touch();
    }
    const end = /[\uD800-\uDBFF]/.test(this.buffer.charAt(readSize - 1)) ? readSize - 1 : readSize;
    const output = this.buffer.slice(0, end);
    this.sent = cursor + output.length;
    return { cursor: this.sent, output, exit: output.length === this.buffer.length ? this.exit : undefined };
  }

  close() {
    this.buffer = "";
    this.wake?.();
    return this.closing ??= stopTerminal(this.pty, this.exited.promise, () => !this.exit);
  }
}
