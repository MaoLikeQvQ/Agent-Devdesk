import { z } from "zod";

const identity = z.string().min(1).max(160);
export const mediaScopeSchema = z.strictObject({
  projectId: identity.nullable(), sessionId: identity, runtimeId: identity.optional(),
});
export type MediaScope = z.infer<typeof mediaScopeSchema>;
export const mediaApiSchema = z.enum(["openrouter-images", "openrouter-chat-images", "pi-image", "openai-images"]);
export type MediaApi = z.infer<typeof mediaApiSchema>;

const modelDraft = z.strictObject({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(100).regex(/^[^\x00-\x1f\x7f]+$/),
  api: mediaApiSchema,
  baseUrl: z.string().trim().min(1).max(2048),
  modelId: z.string().trim().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_./:@+-]{0,199}$/),
  apiKey: z.string().trim().max(4096).regex(/^[\x21-\x7e]*$/).optional(),
  edit: z.boolean(),
  enabled: z.boolean(),
});
const revision = z.number().int().nonnegative();
export const mediaSettingsChangeSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("save"), revision, model: modelDraft }),
  z.strictObject({ action: z.literal("remove"), revision, id: z.string().uuid() }),
]);
export type MediaSettingsChange = z.infer<typeof mediaSettingsChangeSchema>;
export type MediaModelDraft = z.infer<typeof modelDraft>;
export type MediaPreset = Omit<MediaModelDraft, "id" | "apiKey" | "enabled">;
export type MediaModel = MediaPreset & { id: string; enabled: boolean; hasKey: boolean };
export type MediaSettings = { revision: number; models: MediaModel[]; presets: MediaPreset[] };

export const mediaAspectRatios = ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"] as const;
export const mediaSizes = ["1K", "2K", "4K"] as const;
export const mediaLimits = {
  bytes: 12 * 1024 * 1024, pixels: 16_777_216, frames: 30, generatedFrames: 8,
  prompt: 4000, minDelay: 20, maxDelay: 60_000,
};
const prompt = z.string().trim().min(1).max(mediaLimits.prompt);
const durationMs = z.number().int().min(mediaLimits.minDelay).max(mediaLimits.maxDelay).multipleOf(10);
const frame = z.union([
  z.strictObject({ assetId: identity, durationMs }),
  z.strictObject({ prompt, durationMs }),
]);
const imageOptions = {
  modelRef: z.string().min(1).max(200).optional(),
  aspectRatio: z.enum(mediaAspectRatios).optional(),
  size: z.enum(mediaSizes).optional(),
};
export const mediaRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("image"), ...imageOptions, prompt }),
  z.strictObject({ kind: z.literal("edit"), ...imageOptions, prompt, assetId: identity }),
  z.strictObject({
    kind: z.literal("gif"), ...imageOptions,
    frames: z.array(frame).min(2).max(mediaLimits.frames), loop: z.number().int().min(0).max(65_535),
  }),
]);
export type MediaRequest = z.infer<typeof mediaRequestSchema>;
export type MediaFrame = z.infer<typeof frame>;
export type MediaAsset = {
  id: string; name: string; size: number; mimeType: string; source: "attachment" | "upload" | "result";
  width?: number; height?: number; frames?: number; durationMs?: number; loop?: number;
};
export type MediaJob = {
  id: string;
  createdAt: string;
  initiatedBy: "user" | "agent";
  request: MediaRequest;
  status: "pending" | "running" | "succeeded" | "cancelled" | "failed";
  model?: Pick<MediaModel, "id" | "name" | "modelId" | "baseUrl" | "api">;
  requestedCount: number;
  sentCount: number;
  completedCount: number;
  piVersion?: string;
  encoderVersion: string;
  costUsd?: number;
  asset?: MediaAsset;
  error?: string;
};
export type MediaSession = {
  jobs: MediaJob[];
  models: MediaModel[];
  assets: MediaAsset[];
  preferredModel?: string;
};
export type MediaActivity = { pending?: string; running?: string; latest?: string };
