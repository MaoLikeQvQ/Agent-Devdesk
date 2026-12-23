import { z } from "zod";
import { roleSchema, type Role } from "./contracts.js";

export const knowledgeSettingsSchema = z
  .object({
    enabled: z.boolean(),
    recall: z.boolean(),
    shareChecks: z.boolean().optional(),
    reviewWork: z.boolean().optional(),
    modelPolicy: z.enum(["off", "local", "configured"]),
    learningModel: z.string().min(1).nullable(),
    answerModel: z.string().min(1).nullable(),
    dailyTokens: z.number().int().min(0).max(100000000),
    revision: z.number().int().nonnegative(),
  })
  .strict();
export type KnowledgeSettings = z.infer<typeof knowledgeSettingsSchema>;
const reviewTarget = { taskId: z.string().min(1).max(150), goalRevision: z.number().int().min(1) };
export const workReviewSchema = z.discriminatedUnion("action", [
  z.strictObject({ ...reviewTarget, action: z.literal("status") }),
  z.strictObject({ ...reviewTarget, action: z.literal("schedule"), enabled: z.boolean() }),
  z.strictObject({ ...reviewTarget, action: z.literal("preview") }),
  z.strictObject({
    ...reviewTarget, action: z.literal("save"), version: z.string().length(64),
    title: z.string().trim().min(1).max(200), content: z.string().trim().min(1).max(12000),
  }),
]);
export type WorkReviewInput = z.infer<typeof workReviewSchema>;
export type WorkReviewResult = {
  scheduled: boolean;
  saved?: boolean;
  draft?: { title: string; content: string; version: string };
};
export type KnowledgeUsage = {
  purpose: "extract" | "summary" | "answer";
  model: string;
  tokens: number | null;
  calls: number;
  date: string;
};
export type KnowledgeSource = {
  kind: "message" | "task" | "document" | "memory" | "manual" | "summary";
  id: string;
  label: string;
  version: string;
  attemptId?: string;
  sessionId?: string;
  taskId?: string;
  excerpt?: string;
};
export const knowledgeKind = z.enum([
  "fact",
  "preference",
  "decision",
  "procedure",
  "case",
  "summary",
  "document",
  "qa",
]);
export type KnowledgeKind = z.infer<typeof knowledgeKind>;
export type KnowledgeHit = {
  id: string;
  version: number;
  kind: KnowledgeKind;
  title: string;
  content: string;
  topic: string;
  module?: string;
  applicableVersion?: string;
  tags: string[];
  roles: Role[];
  status: "active" | "conflict" | "disabled" | "pending";
  outcome?: "success" | "failure" | "unknown";
  experience?: boolean;
  autoCheck?: boolean;
  reviewAt?: string;
  expiresAt?: string;
  lastVerifiedAt?: string;
  source: KnowledgeSource;
  updatedAt: string;
};
export type AnswerPart = { text: string; citations: string[] };
// User-only, workspace-level lookup. References are local to a single response.
export const localQuestionSchema = z.strictObject({ q: z.string().trim().min(1).max(500) });
export type LocalCitation = {
  key: string;
  owner: string;
  entryId: string;
  title: string;
  version: number;
  source: string;
  quote: string;
};
export type LocalStatement = AnswerPart & { condition?: string };
export type LocalGroup = {
  scope: "project" | "global" | "ungrouped";
  owner: string;
  facts: LocalStatement[];
  conflicts: LocalStatement[];
  suggestions: LocalStatement[];
};
export type LocalAnswer = {
  coverage: "complete" | "partial";
  groups: LocalGroup[];
  citations: LocalCitation[];
};
export type LocalFailure = { code: "LOCAL_BUSY" | "LOCAL_TIMEOUT" | "LOCAL_CHANGED" | "LOCAL_UNAVAILABLE" | "LOCAL_INVALID" };

export type KnowledgeAnswer = {
  mode: "direct" | "model" | "conflict" | "empty" | "extracts";
  parts: AnswerPart[];
  hits: KnowledgeHit[];
  notice?: string;
};
export const knowledgeSearchSchema = z
  .object({
    q: z.string().trim().max(500),
    kind: knowledgeKind.optional(),
    source: z.enum(["memory", "task", "document", "summary", "manual", "message"]).optional(),
    module: z.string().trim().max(120).optional(),
    applicableVersion: z.string().trim().max(120).optional(),
    tag: z.string().max(100).optional(),
    topic: z.string().max(500).optional(),
    taskId: z.string().max(150).optional(),
    history: z.boolean().optional(),
    view: z.enum(["user", "project", "experience", "review"]).optional(),
    offset: z.number().int().min(0).max(1000000).optional(),
  })
  .strict();
export type KnowledgeQuery = z.infer<typeof knowledgeSearchSchema>;
export type KnowledgeResults = { hits: KnowledgeHit[]; more: boolean; revision: string };
export type KnowledgeApplication = {
  taskId: string;
  goalRevision: number;
  appliedAt: string;
  check?: { id: string; codeSha: string; exitCode: number; candidateId?: string };
};
export type KnowledgeDetail = {
  applications?: KnowledgeApplication[];
  entry: KnowledgeHit;
  history: KnowledgeHit[];
  evidence: KnowledgeHit[];
};
export type KnowledgeDocument = {
  path: string;
  allowAnswer?: boolean;
  roles: Role[];
  indexed: number;
  skipped: number;
  updatedAt: string;
  error?: string;
};
export type KnowledgeStatus = {
  settings: KnowledgeSettings;
  usage: KnowledgeUsage[];
  documents: KnowledgeDocument[];
  pending: number;
  failed: number;
  running: boolean;
  error?: string;
  revision: string;
  tags: string[];
};
export const knowledgeEditSchema = z
  .object({
    title: z.string().trim().min(1).max(500),
    content: z.string().trim().min(1).max(50000),
    tags: z.array(z.string().trim().min(1).max(100)).max(30),
    roles: z.array(roleSchema).max(3),
    topic: z.string().trim().max(500),
    module: z.string().trim().max(120).optional(),
    applicableVersion: z.string().trim().max(120).optional(),
  })
  .strict();
export const knowledgeMutationSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("renameTag"),
    from: z.string().trim().min(1).max(100),
    to: z.string().trim().min(1).max(100),
    revision: z.string(),
  }),
  knowledgeEditSchema.extend({
    action: z.literal("create"),
    kind: z.enum(["qa", "preference", "fact", "decision", "procedure"]),
  }),
  knowledgeEditSchema.extend({ action: z.literal("edit"), id: z.string(), expectedVersion: z.number().int() }),
  knowledgeEditSchema.extend({
    action: z.literal("publishExperience"),
    id: z.string(),
    expectedVersion: z.number().int(),
  }),
  z.strictObject({
    action: z.literal("schedule"),
    id: z.string(),
    expectedVersion: z.number().int(),
    reviewAt: z.iso.datetime().nullable(),
    expiresAt: z.iso.datetime().nullable(),
  }),
  z.strictObject({ action: z.literal("verify"), id: z.string(), expectedVersion: z.number().int() }),
  z
    .object({
      action: z.enum(["disable", "restore", "forget", "summarize"]),
      id: z.string(),
      expectedVersion: z.number().int(),
    })
    .strict(),
]);
export type KnowledgeMutation = z.infer<typeof knowledgeMutationSchema>;
export const knowledgeDocumentSchema = z
  .object({
    allowAnswer: z.boolean().optional(),
    action: z.enum(["sync", "remove"]),
    path: z.string().trim().min(1).max(1000),
    roles: z.array(roleSchema).max(3),
  })
  .strict();
export type KnowledgeDocumentInput = z.infer<typeof knowledgeDocumentSchema>;
