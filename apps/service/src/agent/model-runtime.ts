import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import type { ModelSettings, Role } from "../domain/domain.js";

const provider = "agent-devdesk";

export async function createModelRuntime(input: ModelSettings, signal: AbortSignal, thinking: Role["thinkingLevel"] = "off") {
  const baseUrl = new URL(input.baseUrl);
  if (!["http:", "https:"].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password || baseUrl.hash) {
    throw new Error("请输入不含账号或片段的 HTTP(S) 模型接口地址");
  }
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(baseUrl.hostname);
  const apiKey = input.apiKey || (local ? "agent-devdesk-local" : "");
  if (!apiKey) throw new Error("请配置模型 API 密钥");
  const modelRuntime = await ModelRuntime.create({
    modelsPath: null,
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    refreshOnCreate: false,
    allowModelNetwork: false,
    signal,
  });
  const { protocol: api, modelId } = input;
  const known = modelRuntime.getModel(api === "anthropic-messages" ? "anthropic" : "openai", modelId);
  const contextWindow = input.contextWindow ?? known?.contextWindow ?? 256_000;
  modelRuntime.registerProvider(provider, {
    name: "Agent-Devdesk", baseUrl: baseUrl.href, api,
    models: [{
      id: modelId, name: modelId, api, reasoning: thinking !== "off", input: ["text", "image"],
      contextWindow, maxTokens: Math.min(contextWindow, known?.maxTokens ?? 16_384),
      thinkingLevelMap: known?.api === api ? known.thinkingLevelMap : undefined,
      promptCache: known?.api === api ? known.promptCache : undefined,
      cost: known?.api === api ? known.cost : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }],
  });
  await modelRuntime.setRuntimeApiKey(provider, apiKey, { signal });
  const model = modelRuntime.getModel(provider, modelId);
  if (!model) throw new Error("无法加载当前模型");
  return { model, modelRuntime };
}

export async function probeModel(input: ModelSettings, signal: AbortSignal) {
  const { model, modelRuntime } = await createModelRuntime(input, signal);
  const message = await modelRuntime.completeSimple(model, {
    messages: [{ role: "user", content: "Reply OK.", timestamp: Date.now() }],
  }, { maxTokens: 16, signal });
  signal.throwIfAborted();
  return message.stopReason !== "error" && message.stopReason !== "aborted"
    && message.content.some(block => block.type === "text" && block.text.trim());
}
