import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore, InMemoryModelsStore, type ImagesContext } from "@earendil-works/pi-ai";
import type { MediaRequest } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import { builtinImage, type ConfiguredImageModel } from "./models.js";
import { decodeData, still, type MediaFile } from "./raster.js";

const maxResponse = 18 * 1024 * 1024;
const invalid = () => new AppError(502, "IMAGE_RESULT", "图片服务未返回一张有效的内嵌图片，请核对模型和接口协议");
const tooLarge = () => new AppError(502, "IMAGE_RESPONSE_SIZE", "图片服务返回内容超出上限，请降低分辨率");

async function limited(response: Response, signal: AbortSignal): Promise<Response> {
  if (!response.ok || Number(response.headers.get("content-length")) > maxResponse) {
    await response.body?.cancel().catch(() => {});
    if (response.ok) throw tooLarge();
    throw new AppError(502, "IMAGE_HTTP", "图片服务请求失败（HTTP " + response.status + "），请核对连接、权限和额度");
  }
  const reader = response.body?.getReader();
  if (!reader) throw invalid();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponse) throw tooLarge();
      chunks.push(value);
    }
    return new Response(Buffer.concat(chunks), { headers: { "content-type": "application/json" } });
  } finally { await reader.cancel().catch(() => {}); }
}

type Generate = (prompt: string, reference?: MediaFile) => Promise<MediaFile & { costUsd?: number }>;

export async function imageGenerator(
  model: ConfiguredImageModel, input: MediaRequest, active: AbortSignal, authorize: () => void,
): Promise<Generate> {
  const { api, modelId, baseUrl } = model;
  const provider = "devdesk-image";
  const key = model.apiKey || "devdesk-local";
  const runtime = api !== "openai-images" ? await ModelRuntime.create({
    modelsPath: null, credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
    refreshOnCreate: false, allowModelNetwork: false, signal: active,
  }) : undefined;
  if (runtime) {
    const known = builtinImage(model);
    runtime.registerProvider(provider, {
      baseUrl, models: [{
        id: modelId, type: "image", name: model.name, api,
        input: model.edit ? ["text", "image"] : ["text"], output: known?.output ?? ["image"],
        cost: known?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }],
    });
    await runtime.setRuntimeApiKey(provider, key, { signal: active });
  }
  return async (prompt, reference) => {
    const path = api === "openrouter-images" ? "images" : api === "openrouter-chat-images" ? "chat/completions"
      : api === "pi-image" ? "image" : reference ? "images/edits" : "images/generations";
    const target = baseUrl + "/" + path;
    let sent = false;
    let failure: AppError | undefined;
    const timeout = AbortSignal.timeout(120_000);
    const signal = AbortSignal.any([active, timeout]);
    // One confirmed image permits exactly one POST to the configured API, including inside Pi.
    const guarded: typeof fetch = async (url, init) => {
      signal.throwIfAborted();
      const request = new Request(url, init);
      if (sent || request.url !== target || request.method !== "POST") throw invalid();
      authorize();
      sent = true;
      try {
        return await limited(await fetch(request, { redirect: "error", signal }), signal);
      } catch (error) {
        failure = error instanceof AppError ? error :
          new AppError(502, "IMAGE_NETWORK", "图片接口无法连接或返回重定向，请检查地址和网络");
        throw failure;
      }
    };
    try {
      let data: unknown;
      let costUsd: number | undefined;
      if (runtime) {
        const selected = runtime.getModelOfType("image", provider, modelId);
        if (!selected) throw invalid();
        const context: ImagesContext = { input: [{ type: "text", text: prompt }] };
        if (reference) context.input.push({ type: "image", data: reference.bytes.toString("base64"), mimeType: reference.asset.mimeType });
        const result = await runtime.generateImages(selected, context, {
          fetch: guarded, signal, maxRetries: 0, aspectRatio: input.aspectRatio, size: input.size,
        });
        const images = result.output.filter(item => item.type === "image");
        if (!sent || result.stopReason !== "stop" || images.length !== 1) throw invalid();
        data = images[0]!.data;
        const cost = result.usage?.cost;
        if (cost?.totalFromProvider && Number.isFinite(cost.total) && cost.total >= 0) costUsd = cost.total;
      } else {
        // Compatibility is selected at configuration time. Never retry a failed Pi call on a second endpoint.
        const headers = new Headers({ authorization: "Bearer " + key });
        const params = { model: modelId, prompt, n: 1, ...(/^dall-e-[23]$/i.test(modelId) ? { response_format: "b64_json" } : {}) };
        let body: FormData | string;
        if (reference) {
          body = new FormData();
          for (const [field, value] of Object.entries(params)) body.set(field, String(value));
          body.set("image", new Blob([new Uint8Array(reference.bytes)], { type: reference.asset.mimeType }), "reference.png");
        } else {
          headers.set("content-type", "application/json");
          body = JSON.stringify(params);
        }
        const res = await guarded(target, { method: "POST", headers, body });
        const payload = await res.json() as { data?: { b64_json?: string }[] };
        if (!Array.isArray(payload?.data) || payload.data.length !== 1) throw invalid();
        data = payload.data[0]?.b64_json;
      }
      signal.throwIfAborted();
      return { ...await still(decodeData(data)), costUsd };
    } catch (error) {
      active.throwIfAborted();
      if (timeout.aborted) throw new AppError(504, "IMAGE_TIMEOUT", "图片服务请求超时，未自动重试");
      if (failure) throw failure;
      throw error instanceof AppError ? error : invalid();
    }
  };
}
