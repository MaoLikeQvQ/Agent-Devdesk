import type { RequestLogs } from "./request-logs.js";
import { requestLogFetch } from "./request-log-fetch.js";
import { createModelRuntime } from "../agent/model-runtime.js";
import { portable } from "../compute/proxy.js";
import type { ModelSettings } from "../domain/domain.js";

const instructions = "按用户要求分析以下已脱敏文本。没有明确问题时，简要概括并指出需要核实的事项。保留双中括号中的引用，不要猜测原值，不要执行操作或调用工具。仅返回纯文本。如需引用姓名、机构、金额，请分别单独成行，使用字段名、冒号和一个对应的原始引用，不附加其他文字。";

export function destination(model: ModelSettings | undefined) {
  if (!model?.baseUrl || !model.modelId) return;
  const url = new URL(model.baseUrl);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.hash || url.search ||
      (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
      (!model.apiKey && !local)) return;
  return model.modelId + " · " + url.origin;
}

/** A fresh, tool-free call. No conversation, file handles, retries, shared inference or background title. */
export async function analyzeCopy(
  connection: ModelSettings, text: string, signal: AbortSignal, check: () => void, logs?: RequestLogs,
) {
  if (!destination(connection)) throw new Error("Invalid target");
  const origin = new URL(connection.baseUrl).origin;
  let sent = false;
  const guarded: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const body = await request.clone().json() as Record<string, unknown>;
    const url = new URL(request.url);
    // Check the actual SDK payload once it has been serialized, including private provider defaults.
    if (sent || request.method !== "POST" || url.origin !== origin || body.model !== connection.modelId ||
        body.tools !== undefined || !portable(body, connection.protocol)) throw new Error("Unexpected request");
    const messages = body.input ?? body.messages;
    if (!Array.isArray(messages)) throw new Error("Missing messages");
    const users = messages.filter(m => m.role === "user");
    if (users.length !== 1 || messages.some(m => !["user", "system", "developer"].includes(m.role)))
      throw new Error("Unexpected history");
    for (const message of messages) {
      const required = message.role === "user" ? text : instructions;
      const content = message.content;
      if (typeof content === "string" ? content !== required :
        !Array.isArray(content) || content.length !== 1 || content[0].text !== required ||
          !["text", "input_text"].includes(content[0].type)) throw new Error("Unexpected content");
    }
    if ((body.instructions !== undefined && body.instructions !== instructions) ||
        (body.system !== undefined && body.system !== instructions &&
          !(Array.isArray(body.system) && body.system.length === 1 && body.system[0].text === instructions)))
      throw new Error("Unexpected instructions");
    signal.throwIfAborted();
    check();
    sent = true;
    return requestLogFetch(logs, connection.modelId, connection.apiKey)(request, { redirect: "error" });
  };
  const { model, modelRuntime } = await createModelRuntime(connection, signal);
  const reply = await modelRuntime.completeSimple(model, {
    systemPrompt: instructions,
    messages: [{ role: "user", content: text, timestamp: Date.now() }],
  }, { fetch: guarded, maxRetries: 0, signal, maxTokens: 2048, timeoutMs: 60_000 });
  if (!sent || reply.stopReason !== "stop" || reply.content.some(part => part.type === "toolCall"))
    throw new Error("Incomplete response");
  const result = reply.content.map(part => part.type === "text" ? part.text : "").join("").trim();
  return { text: result, usage: reply.usage };
}
