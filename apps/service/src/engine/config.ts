import { z } from "zod";
import { readFile, mkdir, writeFile, rename, rm } from "node:fs/promises";
import { resolve, join, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { AppError } from "./store.js";
import { ExternalSkillCache } from "./external-skill-cache.js";
import { ExternalSkillsDiscovery, externalRoots } from "./external-skills.js";
import {
  thinkingLevelSchema,
  type ThinkingLevel,
} from "@agent-devdesk/contracts/engine/contracts.js";

const roleConfigSchema = z.object({
  harness: z.string().trim().min(1).optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  packages: z
    .array(
      z.union([
        z.string(),
        z.object({
          source: z.string(),
          extensions: z.array(z.string()).optional(),
          skills: z.array(z.string()).optional(),
          prompts: z.array(z.string()).optional(),
        }),
      ]),
    )
    .default([]),
  skillPaths: z.array(z.string()).default([]),
  // Accepted only to diagnose existing configurations without discarding them.
  prompt: z.string().optional(),
});
const schema = z.object({
  investigations: z.object({
    tokenBudget: z.number().int().min(1).max(120_000).optional(),
    timeoutMs: z.number().int().min(1000).max(180_000).optional(),
  }).optional(),
  roles: z
    .object({
      main: roleConfigSchema.extend({
        thinkingLevel: thinkingLevelSchema.default("low"),
      }),
      taskLead: roleConfigSchema.extend({
        thinkingLevel: thinkingLevelSchema.default("high"),
      }),
      worker: roleConfigSchema,
    })
    .catchall(roleConfigSchema),

});
export type RoleConfig = z.infer<typeof roleConfigSchema>;
export type Settings = z.infer<typeof schema>;
export interface ServerConfig {
  updates?: import("../update-gate.js").UpdateGate;
  workspaceMemories?: import("./memory.js").WorkspaceMemoriesReader;
  workspaceMessage?: import("./knowledge-events.js").WorkspaceMessage;
  workspaceReview?: import("./work-evidence.js").WorkspaceReview;
  compute?: { service: import('../compute/service.js').ComputeService; projectId: string };
  defaultApproval?: "human" | "auto";
  project: string;
  dataDir: string;
  /** The managed application root for registered projects. */
  appRoot?: string;
  workspacePolicy?: import("./workspace-policy.js").WorkspacePolicy;
  projectId?: string;
  runtimeId?: string;
  port: number;
  host: "127.0.0.1";
  settingsFile: string;
  piDir: string;
  globalModelSettingsFile: string;
  globalMemoryFile?: string;
  globalSkillsDir?: string;
  globalSkillCache?: ExternalSkillCache;
  projectSkillCache?: ExternalSkillCache;
}
export interface ServiceConfig {
  readonly updates?: import("../update-gate.js").UpdateGate;
  readonly workspaceData?: string;
  readonly requireGit?: () => Promise<void>;
  readonly defaultApproval?: "human" | "auto";
  readonly root: string;
  readonly port: number;
  readonly host: "127.0.0.1";
  readonly piDir: string;
  readonly globalSkillCache?: ExternalSkillCache;
}
export function serviceConfig(
  port: number,
  root = resolve(process.env.AGENT_DEVDESK_DATA_DIR || join(homedir(), ".agent-devdesk"), "engine"),
  piDir = join(root, "pi"),
): ServiceConfig {
  return { root: resolve(root), port, host: "127.0.0.1", piDir: resolve(piDir),
    globalSkillCache: new ExternalSkillCache(new ExternalSkillsDiscovery("global", externalRoots({ scope: "global" }))) };
}
export const serviceModelSettingsFile = (service: ServiceConfig) => join(service.root, "model-settings.sqlite");
export const serviceSkillsDir = (service: ServiceConfig) => join(service.root, "agent-resources");

export function projectConfig(
  service: ServiceConfig,
  project: { id: string; root: string },
): ServerConfig {
  if (!/^P-[a-f0-9]{12}$/.test(project.id))
    throw new AppError(400, "PROJECT_ID", "项目标识无效");
  const dataDir = join(service.root, "projects", project.id);
  return {
    updates: service.updates, defaultApproval: service.defaultApproval, project: project.root, projectId: project.id, appRoot: service.workspaceData ?? service.root,
    dataDir, port: service.port, host: service.host,
    settingsFile: join(dataDir, "config.json"), piDir: service.piDir,
    globalModelSettingsFile: serviceModelSettingsFile(service),
    globalMemoryFile: join(service.root, "memory.sqlite"),
    globalSkillsDir: serviceSkillsDir(service),
    globalSkillCache: service.globalSkillCache,
    projectSkillCache: new ExternalSkillCache(new ExternalSkillsDiscovery("project", externalRoots({ scope: "project", projectRoot: project.root }), project.root)),
  };
}
export function serverConfig(
  project: string,
  dataDir: string,
  port: number,
): ServerConfig {
  return {
    project: resolve(project),
    dataDir: resolve(dataDir),
    port,
    host: "127.0.0.1",
    settingsFile: join(resolve(dataDir), "config.json"),
    piDir: join(resolve(dataDir), "pi"),
    globalModelSettingsFile: join(resolve(dataDir), "model-settings.sqlite"),
    globalMemoryFile: join(resolve(dataDir), "global-memory.sqlite"),
    globalSkillsDir: join(resolve(dataDir), "agent-resources"),
  };
}
export async function loadSettings(config: ServerConfig): Promise<Settings> {
  await mkdir(config.dataDir, { recursive: true });
  try {
    return schema.parse(
      JSON.parse(await readFile(config.settingsFile, "utf8")),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const settings = schema.parse({
      roles: { main: {}, taskLead: {}, worker: {} },
    });
    await writeFile(
      config.settingsFile,
      JSON.stringify(settings, null, 2) + "\n",
      { flag: "wx" },
    );
    return settings;
  }
}
export async function roleConfig(config: ServerConfig, role: string) {
  const profile = (await loadSettings(config)).roles[role];
  if (!profile) throw new Error(`没有配置角色 profile：${role}`);
  if (profile.prompt?.trim())
    throw new AppError(
      400, "INLINE_PROMPT_MIGRATION_REQUIRED",
      `${config.settingsFile}: roles.${role}.prompt 需迁入 Harness package，再清空此字段；原配置未修改`,
    );
  return profile;
}

const settingsWrites = new Map<string, Promise<void>>();

export function saveMainThinkingLevel(config: ServerConfig, level: ThinkingLevel) {
  return saveThinkingLevel(config, "main", level);
}

export function saveTaskLeadThinkingLevel(config: ServerConfig, level: ThinkingLevel) {
  return saveThinkingLevel(config, "taskLead", level);
}

async function saveThinkingLevel(
  config: ServerConfig,
  role: "main" | "taskLead",
  level: ThinkingLevel,
) {
  const key = resolve(config.settingsFile);
  const previous = settingsWrites.get(key) ?? Promise.resolve();
  const write = previous.catch(() => {}).then(() => writeThinkingLevel(config, role, level));
  settingsWrites.set(key, write);
  try {
    await write;
  } finally {
    if (settingsWrites.get(key) === write) settingsWrites.delete(key);
  }
}

async function writeThinkingLevel(config: ServerConfig, role: "main" | "taskLead", level: ThinkingLevel) {
  const current = JSON.parse(await readFile(config.settingsFile, "utf8"));
  const next = {
    ...current,
    roles: {
      ...current.roles,
      [role]: { ...current.roles[role], thinkingLevel: level },
    },
  };
  schema.parse(next);
  const temporary = join(
    dirname(config.settingsFile),
    `.settings-${randomUUID()}.tmp`,
  );
  try {
    await writeFile(temporary, JSON.stringify(next, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, config.settingsFile);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}
