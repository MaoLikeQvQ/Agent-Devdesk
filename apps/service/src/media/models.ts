import { randomUUID } from "node:crypto";
import type { ImageModel, ImageApi } from "@earendil-works/pi-ai";
import { getBuiltinImageModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { mediaApiSchema, type MediaModel, type MediaModelDraft, type MediaPreset, type MediaSettingsChange } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import { scanRules } from "../privacy/rules.js";

export type ConfiguredImageModel = MediaPreset & { id: string; apiKey: string; enabled: boolean };
export type ImageConfig = { revision: number; models: ConfiguredImageModel[] };

const builtin: ImageModel<ImageApi>[] = getBuiltinProviders().flatMap(provider => getBuiltinImageModels(provider));
export const imagePresets: MediaPreset[] = builtin.flatMap(model => {
  const api = mediaApiSchema.safeParse(model.api);
  return api.success && model.input.includes("text") ? [{
    name: model.name, modelId: model.id, baseUrl: model.baseUrl, api: api.data,
    edit: model.input.includes("image"),
  }] : [];
});

export function builtinImage(model: MediaPreset) {
  return builtin.find(entry => entry.id === model.modelId && entry.api === model.api && entry.baseUrl === model.baseUrl);
}

export function publicModel({ apiKey, ...model }: ConfiguredImageModel): MediaModel {
  return { ...model, hasKey: Boolean(apiKey) };
}

export function imageEndpoint(draft: Pick<MediaModelDraft, "api" | "baseUrl" | "apiKey">, previous?: ConfiguredImageModel) {
  const url = URL.parse(draft.baseUrl);
  const local = url && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (!url || url.username || url.password || url.hash || url.search || /[?#\\]/.test(draft.baseUrl) ||
      !(url.protocol === "https:" || (local && url.protocol === "http:"))) {
    throw new AppError(400, "IMAGE_URL", "请使用无账号、参数和片段的 HTTPS 地址，本机可用 HTTP");
  }
  if (draft.api === "openai-images" && url.pathname === "/") url.pathname = "/v1";
  const baseUrl = url.href.replace(/\/+$/, "");
  const unchanged = previous?.baseUrl === baseUrl && previous.api === draft.api;
  if (!unchanged && draft.apiKey === undefined && previous?.apiKey)
    throw new AppError(400, "IMAGE_KEY", "更换接口地址或协议后请重新输入密钥");
  const apiKey = draft.apiKey ?? (unchanged ? previous.apiKey : "");
  if (!local && !apiKey) throw new AppError(400, "IMAGE_KEY", "请配置图片接口的 API 密钥");
  const privateField = (text: string) => (!!apiKey && text.includes(apiKey)) ||
    scanRules({ text, source: "model" }).some(item => item.action === "block" || item.kind === "CREDENTIAL");
  if (privateField(baseUrl))
    throw new AppError(400, "IMAGE_PRIVATE", "请移除名称、地址或模型 ID 中的敏感内容");
  return { baseUrl, apiKey, privateField };
}

function configure(draft: MediaModelDraft, previous: ConfiguredImageModel | undefined): ConfiguredImageModel {
  const { baseUrl, apiKey, privateField } = imageEndpoint(draft, previous);
  if (privateField(draft.name) || privateField(draft.modelId))
    throw new AppError(400, "IMAGE_PRIVATE", "请移除名称、地址或模型 ID 中的敏感内容");
  const model = { ...draft, id: previous?.id ?? randomUUID(), baseUrl, apiKey };
  const known = builtinImage(model);
  if (known && (!known.input.includes("text") || (draft.edit && !known.input.includes("image"))))
    throw new AppError(400, "IMAGE_CAPABILITY", "当前模型未声明相应的输入能力，请检查参考图选项");
  return model;
}

export function changeModels(config: ImageConfig, input: MediaSettingsChange): ImageConfig {
  const id = input.action === "save" ? input.model.id : input.id;
  const previous = config.models.find(item => item.id === id);
  if (config.revision !== input.revision || (id && !previous))
    throw new AppError(409, "IMAGE_CHANGED", "图片设置已变更，请刷新后重试");
  const models = config.models.filter(item => item.id !== id);
  if (input.action === "save") {
    const model = configure(input.model, previous);
    if (models.some(item => item.modelId === model.modelId && item.baseUrl === model.baseUrl && item.api === model.api))
      throw new AppError(409, "IMAGE_DUPLICATE", "这个图片模型已存在，请编辑已有配置");
    if (models.length >= 100) throw new AppError(409, "IMAGE_LIMIT", "图片模型已达 100 个");
    models.push(model);
  }
  return { revision: config.revision + 1, models };
}

export function selectModel(models: ConfiguredImageModel[], requested: string | undefined, edit: boolean) {
  const allowed = models.filter(item => item.enabled && (!edit || item.edit));
  if (!allowed.length)
    throw new AppError(409, "NO_IMAGE_MODEL", edit ? "请先启用能接收参考图的图片模型" : "请在图片设置中启用图片模型");
  const matches = requested ? allowed.filter(item => item.id === requested || item.modelId === requested) : allowed;
  if (matches.length !== 1) throw new AppError(409, "IMAGE_SELECTION",
    "请从 media_catalog 的可用图片模型中选择一个准确的 modelRef，优先尊重用户指定的型号");
  return matches[0]!;
}
