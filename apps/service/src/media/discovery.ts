import { randomUUID } from "node:crypto";
import { AppError } from "../domain/domain.js";
import { imageEndpoint, type ConfiguredImageModel } from "./models.js";

type Connection = { baseUrl: string; apiKey: string };
type Entry = Record<string, unknown>;
const maxBytes = 2 * 1024 * 1024;
const unavailable = () => new AppError(502, "IMAGE_DISCOVERY_FAILED", "无法获取当前连接的图片模型列表，请检查接口地址和凭据");
const record = (value: unknown): value is Entry => !!value && typeof value === "object" && !Array.isArray(value);

async function catalog(url: string, apiKey: string, signal: AbortSignal) {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (apiKey) headers.Authorization = "Bearer " + apiKey;
  const response = await fetch(url, { method: "GET", headers, signal, redirect: "error" });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw unavailable();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw unavailable();
    chunks.push(chunk);
  }
  const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!record(body) || body.error || (!Array.isArray(body.models) && !Array.isArray(body.data))) throw unavailable();
  const rows: { id: unknown; entry: Entry }[] = [];
  for (const key of ["models", "data"]) {
    if (!Array.isArray(body[key])) continue;
    for (const entry of body[key]) {
      if (record(entry)) rows.push({ id: key === "models" ? entry.slug ?? entry.id : entry.id ?? entry.slug, entry });
    }
  }
  return rows;
}

function strings(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").map(item => item.toLowerCase()) : [];
}

function capabilities(id: string, entry: Entry) {
  const arch = record(entry.architecture) ? entry.architecture : {};
  const input = strings(entry.input_modalities ?? arch.input_modalities ?? entry.input);
  const output = strings(entry.output_modalities ?? arch.output_modalities ?? entry.output);
  const endpoints = strings(entry.supported_endpoints ?? entry.endpoints);
  const generates = endpoints.some(path => /(?:^|\/)images\/generations$/.test(path));
  const edits = endpoints.some(path => /(?:^|\/)images\/edits$/.test(path));
  const gpt = /(?:^|\/)(?:gpt-image|chatgpt-image)(?:$|[-.:_])/i.test(id);
  const dalle = /(?:^|\/)dall-e-[23]$/i.test(id);
  // CPA 的 visibility 仅控制对话选单。视觉输入、聊天工具和模型描述均不能证明有图片输出。
  const disabled = entry.disabled === true || entry.enabled === false || entry.active === false ||
    entry.status === "disabled" || entry.supports_image_generation === false ||
    (output.length > 0 && !output.includes("image"));
  const image = gpt || dalle || generates || entry.supports_image_generation === true ||
    entry.type === "image" || output.includes("image");
  const edit = entry.supports_image_editing ?? entry.supports_image_edit ?? entry.edit;
  const noEdit = edit === false || (input.length > 0 && !input.includes("image")) || (generates && !edits);
  return { disabled, image, edit: gpt || edits || edit === true, noEdit };
}

export async function discoverImageModels(connection: Connection, signal?: AbortSignal): Promise<ConfiguredImageModel[]> {
  signal?.throwIfAborted();
  if (connection.baseUrl.length > 2048 || !/^[\x21-\x7e]{0,4096}$/.test(connection.apiKey)) throw unavailable();
  const { baseUrl, apiKey, privateField } = imageEndpoint({ ...connection, api: "openai-images" });
  const timeout = AbortSignal.timeout(10_000);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const results = await Promise.allSettled(["/models?client_version=cpa", "/models"].map(path =>
    catalog(baseUrl + path, apiKey, active)));
  signal?.throwIfAborted();
  if (results.every(result => result.status === "rejected")) throw unavailable();

  const merged = new Map<string, ReturnType<typeof capabilities>>();
  for (const result of results) {
    if (result.status !== "fulfilled") continue;
    for (const { id, entry } of result.value) {
      if (typeof id !== "string" || !/^[a-zA-Z0-9_][a-zA-Z0-9_./:@+-]{0,199}$/.test(id) || id.includes("//")) continue;
      const flags = capabilities(id, entry);
      // 同一 ID 的能力可能分散在两份目录里，任一端明确停用或限制编辑均优先。
      const prior = merged.get(id);
      if (prior) {
        flags.disabled ||= prior.disabled;
        flags.image ||= prior.image;
        flags.edit ||= prior.edit;
        flags.noEdit ||= prior.noEdit;
      }
      merged.set(id, flags);
    }
  }
  const models: ConfiguredImageModel[] = [];
  for (const [modelId, flags] of merged) {
    if (flags.disabled || !flags.image || privateField(modelId)) continue;
    models.push({
      id: randomUUID(), api: "openai-images", baseUrl, apiKey, enabled: true,
      modelId, name: modelId.slice(0, 100), edit: flags.edit && !flags.noEdit,
    });
  }
  return models;
}
