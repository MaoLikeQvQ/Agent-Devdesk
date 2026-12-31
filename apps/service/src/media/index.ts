import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { PI_AI_VERSION } from "@earendil-works/pi-ai";
import {
  mediaLimits, type MediaActivity, type MediaJob, type MediaRequest, type MediaScope,
  type MediaSession, type MediaSettings, type MediaSettingsChange, type PiUsage,
} from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import { scanRules } from "../privacy/rules.js";
import type { ImageConnection, MediaAccess } from "./access.js";
import { discoverImageModels } from "./discovery.js";
import { imageGenerator } from "./images.js";
import { changeModels, imagePresets, publicModel, selectModel, type ConfiguredImageModel } from "./models.js";
import { decodeData, encodeGif, encoderVersion, still, type MediaFile } from "./raster.js";
import { registerMediaRoutes } from "./routes.js";
import { mediaOwner, MediaStore } from "./storage.js";
import { mediaTools, mediaToolNames } from "./tools.js";

export { mediaSessionAccess } from "./access.js";
export type MediaUsage = PiUsage;
type Options = MediaAccess & { onUsage?(event: MediaUsage, scope: MediaScope): void };
type Discovered = { connection: ImageConnection; models: ConfiguredImageModel[]; revision: number };
type Active = {
  scope: MediaScope; owner: string; job: MediaJob; model?: ConfiguredImageModel; referenceHash?: string;
  connection?: ImageConnection;
  controller: AbortController; release(): void; resolve(job: MediaJob): void; timer: NodeJS.Timeout;
};
const stale = () => new AppError(409, "MEDIA_STALE", "生成请求已失效，请重新检查会话和图片设置");
const missing = () => new AppError(404, "MEDIA_ASSET", "请使用本会话中的静态图片");
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const sameModel = (left?: ConfiguredImageModel, right?: ConfiguredImageModel) => JSON.stringify(left) === JSON.stringify(right);
const activeStatus = (job: MediaJob) => job.status === "pending" || job.status === "running";

export class MediaService {
  private database?: MediaStore;
  private readonly active = new Map<string, Active>();
  private readonly workers = new Set<Promise<void>>();
  private closed = false;

  constructor(private readonly data: string, private readonly options: Options) {}

  get hasActivity() { return this.active.size > 0 || this.workers.size > 0; }

  // Route registration precedes the service ownership lock. A competing startup must not
  // mark the active instance's jobs as interrupted during MediaStore recovery.
  private get store() {
    if (!this.database && this.closed) throw stale();
    return this.database ??= new MediaStore(this.data);
  }

  register(app: FastifyInstance, local: (request: FastifyRequest) => void) { registerMediaRoutes(app, this, local); }

  // Discovered references belong to this Main tool set only. They never enter
  // image settings or carry a credential into the transcript or job record.
  tools(target: MediaScope, connection?: ImageConnection, lifetime?: AbortSignal) {
    const scope = { ...target };
    let discovered: Discovered | undefined;
    return mediaTools({
      catalog: async signal => {
        discovered = undefined;
        this.owner(scope);
        let models: ConfiguredImageModel[] = [];
        let warning: string | undefined;
        if (connection && ["openai-completions", "openai-responses", "openai"].includes(connection.protocol)) {
          this.checkConnection(scope, connection);
          try { models = await discoverImageModels(connection, signal); }
          catch {
            signal?.throwIfAborted();
            warning = "未能读取当前连接的图片模型目录，仅列出手动启用的型号。";
          }
          signal?.throwIfAborted();
          this.checkConnection(scope, connection);
        }
        const session = this.session(scope);
        const config = this.store.settings();
        // An explicit configuration, including a disabled one, takes precedence.
        models = models.filter(model => !config.models.some(manual =>
          manual.baseUrl === model.baseUrl && manual.modelId === model.modelId));
        if (connection && models.length) discovered = { connection, models, revision: config.revision };
        return {
          ...session, warning,
          latestUserImageIds: session.assets.some(asset => asset.source === "attachment")
            ? this.options.latestUserImageIds?.(scope) : undefined,
          models: [...session.models, ...models.map(publicModel)],
        };
      },
      create: (request, signal) => this.createRequest(scope, request, signal, discovered),
    }, lifetime);
  }

  private checkConnection(scope: MediaScope, expected: ImageConnection) {
    const current = this.options.imageConnection?.(scope);
    if (!current || current.connectionId !== expected.connectionId || current.protocol !== expected.protocol ||
      current.baseUrl !== expected.baseUrl || current.apiKey !== expected.apiKey) throw stale();
  }

  settings(): MediaSettings {
    const config = this.store.settings();
    return { revision: config.revision, models: config.models.map(publicModel), presets: imagePresets };
  }

  configure(input: MediaSettingsChange) {
    const current = changeModels(this.store.settings(), input);
    this.store.saveSettings(current);
    for (const item of this.active.values()) {
      if (item.model && !sameModel(item.model, current.models.find(model => model.id === item.model?.id)))
        this.stop(item, "图片设置已变化，原请求已停止");
    }
    return this.settings();
  }

  private owner(scope: MediaScope) {
    if (this.closed) throw stale();
    this.options.validate(scope);
    return mediaOwner(scope);
  }

  session(scope: MediaScope): MediaSession {
    const owner = this.owner(scope);
    const models = this.store.settings().models.filter(item => item.enabled).map(publicModel);
    const assets = this.store.assets(owner).filter(asset => asset.mimeType !== "image/gif");
    return {
      jobs: this.store.history(owner), assets: [...assets, ...(this.options.attachments?.(scope) ?? []).reverse()],
      models, preferredModel: this.store.preferred(owner),
    };
  }

  activity(scope: MediaScope): MediaActivity {
    const owner = this.owner(scope);
    const current = this.active.get(owner)?.job;
    return {
      pending: current?.status === "pending" ? current.id : undefined,
      running: current?.status === "running" ? current.id : undefined,
      latest: this.store.latestId(owner),
    };
  }

  prefer(scope: MediaScope, modelRef?: string) {
    const owner = this.owner(scope);
    if (this.active.has(owner)) throw new AppError(409, "MEDIA_ACTIVE", "请先完成或取消正在处理的请求");
    if (modelRef) selectModel(this.store.settings().models, modelRef, false);
    this.store.prefer(owner, modelRef);
  }

  async upload(scope: MediaScope, name: string, data: string) {
    const owner = this.owner(scope);
    const file = await still(decodeData(data), name);
    this.owner(scope);
    this.store.saveAsset(owner, file.asset, file.bytes);
    return file.asset;
  }

  file(scope: MediaScope, id: string): MediaFile {
    const owner = this.owner(scope);
    const asset = this.options.attachments?.(scope).find(item => item.id === id);
    if (!asset) return this.store.file(owner, id);
    const bytes = this.options.readAttachment?.(scope, id);
    if (!bytes || bytes.length !== asset.size) throw missing();
    return { asset, bytes };
  }

  remove(scope: MediaScope, id: string, kind: "job" | "upload") {
    const owner = this.owner(scope);
    if (this.active.has(owner)) throw new AppError(409, "MEDIA_ACTIVE", "请先完成或取消正在处理的请求");
    this.store.remove(owner, id, kind);
  }

  private protect(scope: MediaScope, prompts: string[], models: ConfiguredImageModel[]) {
    for (const text of prompts) {
      if (models.some(model => model.apiKey && text.includes(model.apiKey)) || this.options.protect?.(scope, text)
        || scanRules({ text, source: "chat" }).some(f => f.action === "block" || f.kind === "CREDENTIAL"))
        throw new AppError(400, "MEDIA_PRIVATE", "描述中可能包含凭证或受保护内容，请移除后再生成");
    }
  }

  create(scope: MediaScope, request: MediaRequest, signal?: AbortSignal) {
    return this.createRequest(scope, request, signal);
  }

  private createRequest(scope: MediaScope, request: MediaRequest, signal?: AbortSignal, discovered?: Discovered) {
    signal?.throwIfAborted();
    const owner = this.owner(scope);
    if (this.active.has(owner)) throw new AppError(409, "MEDIA_ACTIVE", "该会话已有媒体请求，请先完成或取消");
    if (this.active.size >= 8) throw new AppError(429, "MEDIA_BUSY", "待处理的生成请求较多，请稍后重试");
    const frames = request.kind === "gif" ? request.frames : [request];
    const prompts = frames.flatMap(frame => "prompt" in frame ? [frame.prompt] : []);
    if (prompts.length > mediaLimits.generatedFrames)
      throw new AppError(400, "MEDIA_LIMIT", "一次最多用模型生成 8 张图片");
    const references = frames.flatMap(frame => "assetId" in frame ? [frame.assetId] : []);
    if (references.length) {
      const assets = this.session(scope).assets;
      if (references.some(id => !assets.some(asset => asset.id === id))) throw missing();
    }
    const config = this.store.settings();
    const candidates = discovered && prompts.length ? discovered : undefined;
    if (candidates) {
      if (candidates.revision !== config.revision) throw stale();
      this.checkConnection(scope, candidates.connection);
    }
    const models = candidates ? [...config.models, ...candidates.models] : config.models;
    this.protect(scope, prompts, models);
    const preferred = this.store.preferred(owner);
    const model = prompts.length ? selectModel(models, request.modelRef ?? preferred, request.kind === "edit") : undefined;
    if (preferred && model && model.id !== preferred)
      throw new AppError(409, "IMAGE_PREFERRED", "当前主会话已指定图片模型，请遵循 media_catalog 返回的 preferredModel");
    if ((!model || model.api === "openai-images") && (request.size || request.aspectRatio))
      throw new AppError(400, "IMAGE_OPTIONS", "仅 Pi 图片模型可指定比例与分辨率");
    const job: MediaJob = {
      id: randomUUID(), createdAt: new Date().toISOString(), initiatedBy: "agent", request, completedCount: 0,
      requestedCount: prompts.length, sentCount: 0, status: model ? "pending" : "running",
      piVersion: model && model.api !== "openai-images" ? PI_AI_VERSION : undefined, encoderVersion,
      model: model && { id: model.id, name: model.name, api: model.api, modelId: model.modelId, baseUrl: model.baseUrl },
    };
    const referenceHash = request.kind === "edit" ? hash(this.file(scope, request.assetId).bytes) : undefined;
    const { promise: done, resolve } = Promise.withResolvers<MediaJob>();
    const stop = () => this.stop(item, "本次生成已取消");
    const release = this.options.hold?.(scope, stop);
    try { this.store.add(owner, job); }
    catch (error) { release?.(); throw error; }
    const item: Active = {
      scope, owner, job, model, referenceHash, controller: new AbortController(), resolve,
      connection: model && candidates?.models.includes(model) ? candidates.connection : undefined,
      release: () => { signal?.removeEventListener("abort", stop); release?.(); },
      timer: setTimeout(() => this.stop(item, "等待确认超时，未发送请求"), 5 * 60_000).unref(),
    };
    this.active.set(owner, item);
    signal?.addEventListener("abort", stop, { once: true });
    if (!model) this.start(item);
    return { job: structuredClone(item.job), done };
  }

  private entry(scope: MediaScope, id: string) {
    const item = this.active.get(this.owner(scope));
    if (!item || item.job.id !== id || item.scope.runtimeId !== scope.runtimeId) throw stale();
    return item;
  }
  confirm(scope: MediaScope, id: string) {
    const item = this.entry(scope, id);
    if (item.job.status !== "pending") throw stale();
    this.start(item);
    return structuredClone(item.job);
  }
  cancel(scope: MediaScope, id: string) { this.stop(this.entry(scope, id), "本次生成已取消"); }
  assertIdle(projectId: string) {
    for (const item of this.active.values()) {
      if (!item.scope.runtimeId && item.scope.projectId === projectId)
        throw new AppError(409, "MEDIA_ACTIVE", "请先完成或取消项目中的图片与 GIF 请求");
    }
  }
  cancelSession(scope: MediaScope) {
    const item = this.active.get(mediaOwner(scope));
    if (item) this.stop(item, "会话已关闭");
  }

  private authorize(item: Active) {
    item.controller.signal.throwIfAborted();
    this.owner(item.scope);
    if (this.active.get(item.owner) !== item) throw stale();
    if (item.model) {
      const current = this.store.settings().models;
      if (item.connection) this.checkConnection(item.scope, item.connection);
      else if (!sameModel(item.model, current.find(model => model.id === item.model?.id))) throw stale();
      const input = item.job.request;
      this.protect(item.scope, input.kind === "gif"
        ? input.frames.flatMap(frame => "prompt" in frame ? [frame.prompt] : []) : [input.prompt], current);
    }
  }

  private start(item: Active) {
    try { this.authorize(item); }
    catch (error) {
      this.stop(item, "生成授权已变化，请重新创建请求");
      throw error;
    }
    if (this.workers.size >= 2) {
      this.stop(item, "已有两项生成任务正在运行，请稍后重试");
      return;
    }
    clearTimeout(item.timer);
    item.timer = setTimeout(() => this.stop(item, "媒体生成超时，未自动重试"), 10 * 60_000).unref();
    item.job.status = "running";
    try { this.store.update(item.owner, item.job); }
    catch (error) {
      this.stop(item, "无法保存媒体记录，本次生成已停止");
      throw error;
    }
    const worker = this.run(item).then(file => {
      this.authorize(item);
      this.finish(item, { ...item.job, status: "succeeded", asset: file.asset }, file.bytes);
    }).catch((error: unknown) => {
      if (!item.controller.signal.aborted) this.finish(item, {
        ...item.job, status: "failed", error: error instanceof AppError ? error.message : "媒体处理失败，请核对接口或素材",
      });
    }).finally(() => { this.workers.delete(worker); });
    this.workers.add(worker);
  }

  private finish(item: Active, job: MediaJob, bytes?: Buffer) {
    if (this.active.get(item.owner) !== item) return;
    // A full disk must not keep the agent waiting or trigger another external call.
    try { this.store.update(item.owner, job, bytes); }
    catch {
      job = { ...job, asset: undefined, status: "failed", error: "无法保存媒体记录，请检查本机剩余空间" };
      try { this.store.update(item.owner, job); }
      catch { console.warn("Agent-Devdesk: unable to persist media result"); }
    }
    item.job = job;
    this.active.delete(item.owner);
    clearTimeout(item.timer);
    item.release();
    item.resolve(job);
  }
  private stop(item: Active, error: string) {
    if (!activeStatus(item.job)) return;
    item.controller.abort();
    this.finish(item, { ...item.job, status: "cancelled", error });
  }

  private async run(item: Active): Promise<MediaFile> {
    const { job, scope, model, controller: { signal } } = item;
    const input = job.request;
    const generate = model && await imageGenerator(model, input, signal, () => {
      this.authorize(item);
      if (job.sentCount >= job.requestedCount) throw stale();
      job.sentCount++;
      this.store.update(item.owner, job);
    });
    const report = (start: number, status: MediaUsage["status"], costUsd?: number) => {
      try {
        this.options.onUsage?.({
          sessionId: scope.sessionId, tool: mediaToolNames[input.kind], provider: model?.api ?? "local",
          durationMs: Date.now() - start, model: model?.modelId, status, costUsd,
        }, scope);
      } catch { /* Usage recording must not trigger a second paid request. */ }
    };
    const image = async (prompt: string, reference?: MediaFile) => {
      if (!generate) throw stale();
      this.authorize(item);
      const start = Date.now();
      const sentBefore = job.sentCount;
      try {
        const result = await generate(prompt, reference);
        this.authorize(item);
        job.costUsd = result.costUsd === undefined || (job.completedCount > 0 && job.costUsd === undefined)
          ? undefined : (job.costUsd ?? 0) + result.costUsd;
        job.completedCount++;
        this.store.update(item.owner, job);
        report(start, "ok", result.costUsd);
        return result;
      } catch (error) {
        if (job.sentCount > sentBefore) report(start, signal.aborted ? "cancelled" : "error");
        throw error;
      }
    };
    if (input.kind === "image") return image(input.prompt);
    if (input.kind === "edit") {
      const source = this.file(scope, input.assetId);
      if (hash(source.bytes) !== item.referenceHash) throw stale();
      return image(input.prompt, await still(source.bytes));
    }
    const start = Date.now();
    try {
      const gif = await encodeGif(input.frames, input.loop, async frame => {
        this.authorize(item);
        return "assetId" in frame ? this.file(scope, frame.assetId).bytes : (await image(frame.prompt)).bytes;
      }, signal);
      if (!model) { job.costUsd = 0; report(start, "ok", 0); }
      return gif;
    } catch (error) {
      if (!model) report(start, signal.aborted ? "cancelled" : "error", 0);
      throw error;
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const item of this.active.values()) this.stop(item, "服务正在关闭");
    await Promise.allSettled(this.workers);
    this.database?.close();
  }
}
