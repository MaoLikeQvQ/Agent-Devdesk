// Keep a cancelled waiter's place in the chain until its predecessor finishes.
// Otherwise a third task could enter while the first is still rechecking.
export class DeliveryQueue {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(project: string, signal: AbortSignal, work: () => Promise<T>, waiting: () => void): Promise<T> {
    signal.throwIfAborted();
    const previous = this.tails.get(project);
    if (previous) waiting();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tail = previous ? previous.then(() => gate) : gate;
    this.tails.set(project, tail);
    const cleanup = () => {
      if (this.tails.get(project) === tail) this.tails.delete(project);
    };
    void tail.then(cleanup);
    let abort!: () => void;
    try {
      if (previous) {
        const cancelled = new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
        });
        await Promise.race([previous, cancelled]);
      }
      signal.throwIfAborted();
      return await work();
    } finally {
      if (abort) signal.removeEventListener("abort", abort);
      release();
    }
  }
}
