import type { ClientInfo } from "@agent-devdesk/contracts";
import { command, desktop, findCli, localEnvironment, type ProbeEnvironment, type RpcSession } from "./compute-client-process.js";

type Data = Record<string, unknown>;
type Quota = ClientInfo["quotas"][number];
const commands = { codex: "codex", claude: "claude", antigravity: "agy" };
const apps = { codex: "Codex", claude: "Claude", antigravity: "Antigravity" };

function object(value: unknown): Data {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Data : {};
}

function parse(value: string): unknown {
  try { return JSON.parse(value); } catch { return undefined; }
}

// Never return arbitrary output, account fields, error messages or full paths.
function models(rows: unknown): string[] {
  if (!Array.isArray(rows)) return [];
  const names = rows.map(row => typeof row === "string" ? row : object(row).model ?? object(row).id);
  return [...new Set(names.filter((model): model is string => typeof model === "string" &&
    /^(?:gpt|codex|o\d|claude|gemini|orchestrator|antigravity|auto)[A-Za-z0-9._:-]{0,80}$/i.test(model)))].slice(0, 200);
}

function resetAt(value: unknown) {
  const millis = typeof value === "number" ? value * 1000 :
    typeof value === "string" && /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : NaN;
  return millis > 0 && millis < 8.64e15 ? new Date(millis).toISOString() : null;
}

function percentage(value: unknown) {
  return typeof value === "number" && value >= 0 && value <= 100 ? value : null;
}

function codexLimits(result: Data) {
  const buckets = Object.entries(object(result.rateLimitsByLimitId));
  if (!buckets.length) buckets.push(["codex", result.rateLimits]);
  const quotas: Quota[] = [];
  for (const [id, value] of buckets.slice(0, 24)) {
    const label = /^(codex|gpt)[a-z0-9_.-]{0,60}$/i.test(id) ? id : "Codex";
    const bucket = object(value);
    for (const window of ["primary", "secondary"]) {
      const row = object(bucket[window]);
      const used = percentage(row.usedPercent);
      if (used === null) continue;
      const minutes = row.windowDurationMins;
      const duration = typeof minutes === "number" && Number.isSafeInteger(minutes) && minutes > 0
        ? minutes % 60 === 0 ? minutes / 60 + "h" : minutes + "m"
        : window === "primary" ? "主窗口" : "次窗口";
      quotas.push({ label: label + " · " + duration, remainingPercent: 100 - used, resetAt: resetAt(row.resetsAt) });
    }
    const spend = object(bucket.individualLimit);
    const remaining = percentage(spend.remainingPercent);
    if (remaining !== null && spend.limit !== "unlimited") {
      quotas.push({ label: label + " · 月度", remainingPercent: remaining, resetAt: resetAt(spend.resetsAt) });
    }
  }
  return quotas;
}

function codexProbe(info: ClientInfo): RpcSession {
  let send: (value: object) => void;
  let next = 0;
  const pending = new Set<number>();
  const request = (method: string, params: Data = {}) => {
    pending.add(++next);
    send({ id: next, method, params });
  };
  return {
    start(write) {
      send = write;
      request("initialize", { clientInfo: { name: "devdesk_probe", title: "Devdesk", version: "0.1" } });
    },
    receive(line) {
      const message = object(parse(line));
      const id = message.id;
      if ("method" in message || typeof id !== "number" || !pending.delete(id)) return false;
      const result = object(message.result);
      if (id === 1) {
        if (!message.result) return true;
        send({ method: "initialized", params: {} });
        request("account/read", { refreshToken: false });
        request("account/rateLimits/read");
        request("model/list", { limit: 100, includeHidden: false });
      } else if (id === 2) {
        if (object(result.account).type) info.status = "ready";
        else if (result.account === null && result.requiresOpenaiAuth !== false) info.status = "signedOut";
      } else if (id === 3) {
        info.quotas = codexLimits(result);
      } else {
        info.models = models([...info.models, ...models(result.data)]);
        if (next < 7 && typeof result.nextCursor === "string" && result.nextCursor) {
          request("model/list", { limit: 100, includeHidden: false, cursor: result.nextCursor });
        }
      }
      return pending.size === 0;
    },
  };
}

function agyLimits(output: string) {
  const data = parse(output);
  const body = object(data);
  const rows = Array.isArray(data) ? data : body.quotas ?? body.limits;
  const quotas: Quota[] = [];
  if (!Array.isArray(rows)) return [];
  for (const entry of rows.slice(0, 48)) {
    const row = object(entry);
    const group = row.modelGroup ?? row.model_group ?? row.group;
    if (typeof group !== "string" || !/^(?:gemini|claude|gpt|antigravity)[a-z0-9 +/()._-]{0,60}$/i.test(group)) continue;
    const remainingPercent = percentage(row.remainingPercent ?? row.remaining_percent);
    const count = row.remaining;
    const remaining = typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
    if (remainingPercent === null && remaining === undefined) continue;
    const window = row.limit;
    const label = typeof window === "string" && /^(?:weekly|daily|\d+[- ]?(?:h|hours?))$/i.test(window)
      ? group + " · " + window : group;
    quotas.push({ label, remainingPercent, remaining, resetAt: resetAt(row.resetsAt ?? row.resets_at) });
  }
  return quotas;
}

async function inspect(id: ClientInfo["id"], env: ProbeEnvironment, signal: AbortSignal) {
  const info: ClientInfo = { id, installed: false, status: "unavailable", models: [], quotas: [] };
  const file = await findCli(env, commands[id]);
  if (!file) {
    const bundle = await desktop(env, apps[id]);
    if (bundle) {
      info.installed = true;
      info.version = bundle.version;
      info.status = "unknown";
      info.note = "已检测到桌面应用，未找到可用命令行工具";
    }
    return info;
  }
  info.installed = true;
  info.status = "unknown";
  const timeout = AbortSignal.timeout(env.timeout);
  const probe = AbortSignal.any([signal, timeout]);
  const run = (args: string[], rpc?: RpcSession) => command(env, file, args, probe, rpc);
  try {
    info.version = (await run(["--version"])).match(/\b(?:v)?(\d+\.\d+\.\d+)\b/)?.[1];
    if (!info.version) {
      info.note = "无法确认命令行工具版本，未发起账户查询";
    } else if (id === "codex") {
      await run(["app-server", "--listen", "stdio://"], codexProbe(info));
    } else if (id === "claude") {
      const auth = object(parse(await run(["auth", "status", "--json"])));
      if (typeof auth.loggedIn === "boolean") info.status = auth.loggedIn ? "ready" : "signedOut";
      info.note = "登录检查不返回模型和额度";
    } else if (info.version.localeCompare("1.5.22", "en", { numeric: true }) >= 0) {
      // Older versions do not have the usage subcommand. Never submit /usage
      // through a prompt, or infer quotas by parsing human-readable messages.
      const listing = await run(["models"]);
      const json = parse(listing);
      const lines = listing.split(/\r?\n/).map(line => line.trim().replace(/^[-*]\s+/, ""));
      info.models = models(Array.isArray(json) ? json : object(json).models ?? lines);
      info.quotas = agyLimits(await run(["usage", "--json"]));
      if (info.quotas.length) info.status = "ready";
    } else {
      info.note = "需要 Antigravity CLI 1.5.22 或更新版本才能查询额度";
    }
  } catch {
    signal.throwIfAborted();
    info.note = "无法读取客户端状态";
  }
  if (timeout.aborted) info.note = "探测超时，已保留读取到的信息";
  else if (!info.quotas.length) info.note ??= "客户端未提供可识别的额度";
  return info;
}

export async function inspectClients(signal: AbortSignal, env: ProbeEnvironment) {
  signal.throwIfAborted();
  const result = await Promise.all((["codex", "claude", "antigravity"] as const).map(id => inspect(id, env, signal)));
  signal.throwIfAborted();
  return result;
}

export async function probeClients(signal: AbortSignal): Promise<ClientInfo[]> {
  return inspectClients(signal, await localEnvironment());
}
