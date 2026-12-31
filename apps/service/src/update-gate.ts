import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { AppError } from "./domain/domain.js";

type Command = "freeze" | "resume" | "stop";
type Status = "idle" | "busy" | "unknown" | "resumed" | "stopping";

/** One service, one event loop. Never yield between claiming admission and
 * recording work, or between closing admission and inspecting all schedulers. */
export class UpdateGate {
  private pending = 0;
  private owner?: string;
  private deadline = 0;
  private timer?: NodeJS.Timeout;
  private stopping = false;
  private probe?: () => boolean;

  constructor(private readonly timeoutMs = 15_000) {}

  bind(app: FastifyInstance, busy: () => boolean) {
    const unavailable = { code: "UPDATE_PENDING", message: "正在准备更新，请稍后重试" };
    app.addHook("onReady", async () => { this.probe = busy; });
    // Reject before project pre-handlers; check again in the handler since a
    // request can still be parsing its body when the parent freezes admission.
    app.addHook("onRequest", async (request, reply) => {
      if (this.frozen && !["GET", "HEAD", "OPTIONS"].includes(request.method)) return reply.code(503).send(unavailable);
    });
    app.addHook("onRoute", route => {
      // Snapshots and event streams only observe work. Other handlers (including
      // project startup and async validation) own an admission until they return,
      // even if the client has already disconnected.
      if ((route.method === "GET" || route.method === "HEAD") && /\/(events|health|snapshot)$/.test(route.url)) return;
      const handler = route.handler;
      const gate = this;
      route.handler = async function (request, reply) {
        if (gate.frozen) return reply.code(503).send(unavailable);
        const release = gate.enter();
        try { return await handler.call(this, request, reply); }
        finally { release(); }
      };
    });
  }

  get frozen() { return this.stopping || this.owner !== undefined; }

  assertOpen() {
    if (this.frozen) throw new AppError(503, "UPDATE_PENDING", "正在准备更新，请稍后重试");
  }

  enter() {
    this.assertOpen();
    this.pending++;
    let released = false;
    return () => {
      if (!released) this.pending--;
      released = true;
    };
  }

  private release() {
    clearTimeout(this.timer);
    this.owner = undefined;
  }

  close() {
    this.stopping = true;
    this.release();
  }

  control(command: Command, id: string): Status {
    if (this.stopping || !id) return "unknown";
    if (this.owner && Date.now() >= this.deadline) this.release();
    if (this.owner && this.owner !== id) return "unknown";
    if (command === "resume") {
      this.release();
      return "resumed";
    }
    if (!this.owner) {
      if (command !== "freeze") return "unknown";
      this.owner = id;
      this.deadline = Date.now() + this.timeoutMs;
      this.timer = setTimeout(() => this.release(), this.timeoutMs).unref();
    }
    let result: Status = "unknown";
    try {
      if (this.pending > 0) result = "busy";
      else if (this.probe) {
        const busy = this.probe();
        if (busy === true) result = "busy";
        else if (busy === false && Date.now() < this.deadline) result = "idle";
      }
    } catch { /* A failed or incomplete scheduler read is never an idle vote. */ }
    if (result !== "idle") this.release();
    else if (command === "stop") {
      this.close();
      return "stopping";
    }
    return result;
  }
}

/** Only the managed parent owns this pipe. No update control is registered on HTTP. */
export function listenForUpdates(gate: UpdateGate, input: Readable, output: Writable, shutdown: () => void) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    gate.close();
    lines.close();
    shutdown();
  };
  lines.once("close", end);
  lines.once("error", end);
  input.once("close", end);
  output.once("error", end);
  lines.on("line", line => {
    if (ended || line.length > 4096) return;
    let message: unknown;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== "object" || !("update" in message) || !("id" in message)) return;
    const { update, id } = message;
    if (typeof id !== "string" || !id || id.length > 256 ||
        (update !== "freeze" && update !== "resume" && update !== "stop")) return;
    const status = gate.control(update, id);
    output.write(JSON.stringify({ update: id, status }) + "\n");
    if (status === "stopping") end();
  });
}
