import { z } from "zod";
import type { Role, Status } from "@agent-devdesk/contracts";
export type { Project, Task, Status, TaskEvent, Skill, Check, Proposal, Role, RoleId, Run as RoleRun, TaskMessage as Message, TaskQuestion } from "@agent-devdesk/contracts";

export const roles = ["main", "taskLead", "worker"] as const;
export const activeStates = new Set<Status>(["planning", "implementing", "verifying", "archiving", "cancelling"]);
export const BrowserStep = z.object({
  kind: z.enum(["goto", "click", "fill", "text", "exactText", "visible"]),
  selector: z.string().max(2_000).optional(),
  value: z.string().max(8_000).optional(),
});
export const TaskInput = z.object({
  title: z.string().trim().min(1).max(120),
  goal: z.string().trim().min(1).max(32_000),
  testCommand: z.string().trim().max(2048).optional(),
  previewCommand: z.string().trim().max(2048).optional(),
  browserSteps: z.array(BrowserStep).max(40).optional(),
});
const Price = z.number().nonnegative().max(1_000_000);
export const ModelInput = z.object({
  protocol: z.enum(["openai-completions", "openai-responses", "anthropic-messages"]),
  baseUrl: z.string().trim().url().refine(url => ["http:", "https:"].includes(new URL(url).protocol), "需使用 HTTP 或 HTTPS 接口"),
  modelId: z.string().trim().min(1).max(200),
  contextWindow: z.number().int().positive().safe().nullish(),
  costProtection: z.boolean().optional(),
  apiKey: z.string().trim().max(4096).optional(),
  pricing: z.object({ input: Price, output: Price, cacheRead: Price.optional(), cacheWrite: Price.optional() }).nullish(),
});
export type ModelSettings = Omit<import("@agent-devdesk/contracts").ModelSettings, "hasKey"> & { apiKey: string };
export const RoleConfig = z.object({
  id: z.enum(roles),
  name: z.string().trim().min(1).max(80),
  instructions: z.string().trim().max(20_000),
  modelId: z.string().trim().max(200).optional(),
  connectionId: z.string().uuid().optional(),
  thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
  skillIds: z.array(z.string().trim().min(1)).max(100),
  harness: z.string().trim().min(1).max(4096).optional(),
  workerSlots: z.union([z.literal(3), z.literal(8)]).optional(),
  extensions: z.array(z.string().trim().min(1)).max(30),
  tools: z.array(z.enum(["read", "find", "grep", "ls", "edit", "write", "bash"])).max(7),
});
export const defaultRoles: Role[] = [
  { id: "main", name: "Main", instructions: "", skillIds: [], extensions: [], tools: ["read", "find", "grep", "ls", "write", "edit"] },
  { id: "taskLead", name: "TaskLead", instructions: "", skillIds: [], extensions: [], tools: ["read", "find", "grep", "ls", "edit", "write", "bash"] },
  { id: "worker", workerSlots: 3, thinkingLevel: "low", name: "Worker", instructions: "", skillIds: [], extensions: [], tools: ["read", "find", "grep", "ls", "write", "edit", "bash"] },
];
export const now = () => new Date().toISOString();

export class AppError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
