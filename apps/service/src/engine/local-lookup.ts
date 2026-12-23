import { setImmediate as yieldTurn } from "node:timers/promises";
import type { LocalFailure } from "@agent-devdesk/contracts/engine/knowledge.js";
import { composeLocal } from "./local-answer.js";
import { readLocal, recheckLocal } from "./local-sources.js";
import type { LocalContext } from "./local-types.js";

const limits = { concurrent: 2, timeoutMs: 5000, candidates: 120, citations: 20, bytes: 128 * 1024 };
export class LocalError extends Error {
  constructor(readonly code: LocalFailure["code"]) { super(code); }
}

/** One admission counter per workspace server, not per project or UI. */
export class LocalLookup {
  private active = 0;
  constructor(private readonly budget = limits) {}

  async ask(sources: Pick<LocalContext, "store" | "registry">, q: string, signal: AbortSignal) {
    if (this.active >= this.budget.concurrent) throw new LocalError("LOCAL_BUSY");
    this.active++;
    try {
      const deadline = performance.now() + this.budget.timeoutMs;
      const check = () => {
        signal.throwIfAborted();
        if (performance.now() >= deadline) throw new LocalError("LOCAL_TIMEOUT");
      };
      const ctx = { ...sources, q, check, limit: this.budget.candidates };
      const batch = await readLocal(ctx);
      if (batch.failed && !batch.completed) throw new LocalError("LOCAL_UNAVAILABLE");
      const { answer, used } = composeLocal(ctx, batch, this.budget.citations);
      if (Buffer.byteLength(JSON.stringify(answer)) > this.budget.bytes) throw new LocalError("LOCAL_UNAVAILABLE");
      // Allow pending disconnects, edits and revocations to run. Never await
      // between the final authoritative reads and returning the whole answer.
      await yieldTurn();
      check();
      const current = recheckLocal(ctx, used);
      check();
      if (!current) throw new LocalError("LOCAL_CHANGED");
      return answer;
    } finally { this.active--; }
  }
}
