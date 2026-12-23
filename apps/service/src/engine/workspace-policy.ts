import { lstat } from "node:fs/promises";
import { dirname, join, matchesGlob, relative, resolve, sep } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { canonicalPath, isGitPath, within } from "../agent/agent-workspace.js";
import { sdkToolPath } from "./activity.js";
import type { ActorInput } from "./agents.js";
import type { ServerConfig } from "./config.js";
import type { Store } from "./store.js";

export interface WorkspacePolicy {
  capabilities?: import("../pi/service.js").PiCapabilities;
  tools(role: ActorInput["role"]): string[];
  previews?(signal: AbortSignal, fullAccess?: () => AbortSignal | undefined): ToolDefinition[];
  stopPreview?(): Promise<unknown>;
}

const mutations = new Set(["write", "edit", "bash"]);
const denied = { block: true, reason: "当前角色或路径超出本次授权范围" } as const;

/** Native SDK tools share the desktop role grants. Business tools check their own revisions. */
export function actorWorkspace(
  config: ServerConfig, store: Store, input: ActorInput, harnessRoot: string | undefined, selectedSkills: (string | undefined)[],
  projectTools: readonly string[] = [],
) {
  const policy = config.workspacePolicy;
  if (!policy) return;
  const { role, cwd, sessionId, taskId } = input;
  const session = join(config.dataDir, "sessions", sessionId);
  const skills = selectedSkills.flatMap(path => path ? [dirname(path)] : []);
  if (role === "main" && harnessRoot) skills.push(join(harnessRoot, "skills"));
  const tools = policy.tools(role).filter(name => {
    if (!mutations.has(name)) return true;
    if (role === "main") return name !== "bash";
    if (role === "worker" && !input.implementationWorker) return false;
    return !!taskId && store.task(taskId).worktree === cwd;
  });
  const allowed = new Set([...tools, ...input.tools.map(tool => tool.name), ...projectTools]);
  async function check(name: string, args: Record<string, unknown>) {
    if (!allowed.has(name)) return denied;
    if (!tools.includes(name)) return;
    const write = mutations.has(name);
    const task = taskId ? store.task(taskId) : undefined;
    if (write && role !== "main" && (task?.worktree !== cwd ||
        (!input.goalUpdate && task.status !== "running"))) return denied;
    if (name === "bash") return;
    const path = sdkToolPath(cwd, args.path ?? ".");
    if (!path) return denied;
    try {
      if (await canonicalPath(path) !== path || isGitPath(cwd, path)) return denied;
      if (write) {
        const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (info && (!info.isFile() || info.nlink !== 1)) return denied;
      }
      args.path = path;
      if (!write && name === "read" && skills.some(root => within(root, path))) return;
      if (role === "main") {
        const parts = relative(session, path).split(sep);
        if (parts[0] === "planning") {
          const scope = store.currentScopeQuestion(sessionId);
          const change = parts[2];
          if (!scope?.confirmed || parts[1] !== scope.id || !change || !/^task-[a-f0-9]+$/.test(change)) return denied;
          const folder = join(session, "planning", scope.id, change, "openspec", "changes", change);
          if (!write || (within(folder, path) && (await lstat(folder)).isDirectory())) return;
          return denied;
        }
        if (parts[0] === "attachments") {
          if (!write) return;
          const directory = parts[1];
          if (directory && /^\.edit-[a-z0-9]+(?:-[a-z0-9]+)*-v[1-9]\d*$/.test(directory) &&
              (await lstat(join(session, "attachments", directory))).isDirectory()) return;
          return denied;
        }
        if (write) return denied;
      }
      if (!write && task?.prototypes?.some(ref => within(join(config.dataDir, ref.path), path))) return;
      if (!write && dirname(path) === join(config.dataDir, "attachments")) {
        const id = relative(dirname(path), path);
        if (task?.attachmentIds.includes(id) || store.sessionAttachments(sessionId).some(file => file.id === id)) return;
        return denied;
      }
      if (!within(cwd, path) || (config.appRoot && within(config.appRoot, path))) return denied;
      const local = relative(cwd, path);
      const top = local.split(sep)[0]?.toLowerCase();
      if (top === ".agent-devdesk" || top === ".pidone") return denied;
      if (role === "worker" && write) {
        if (top === "openspec") return denied;
        if (input.ownedPaths?.length && !input.ownedPaths.some(owner =>
          within(resolve(cwd, owner), path) || matchesGlob(local, owner))) return denied;
      }
    } catch { return denied; }
  }
  return { tools: [...allowed], check };
}
