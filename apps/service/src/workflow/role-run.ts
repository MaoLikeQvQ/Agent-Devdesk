import type { Role, RoleId, RoleRun, Task } from "../domain/domain.js";
import { AppError, now } from "../domain/domain.js";
import { permittedTools } from "../domain/roles.js";
import type { Store } from "../storage/store.js";
import { randomUUID } from "node:crypto";
import type { SessionPreferences } from "@agent-devdesk/contracts";

export function resolveRoleModel(store: Store, role: Role | undefined, preferences?: SessionPreferences) {
  if (!role) throw new AppError(409, "ROLE_MISSING", "缺少当前阶段的角色配置");
  const connectionId = preferences?.connectionId ?? role.connectionId ?? store.defaultConnectionId() ?? undefined;
  const connection = connectionId ? store.connection(connectionId) : undefined;
  const configured = connection ?? store.model();
  const modelId = preferences?.connectionId ? configured.modelId : role.modelId || configured.modelId;
  const thinkingLevel = preferences?.thinkingLevel ?? role.thinkingLevel;
  if (!modelId || !configured.baseUrl) throw new AppError(409, "MODEL_REQUIRED", "请先在模型设置中配置接口地址和模型 ID");
  const model = {
    modelId, protocol: configured.protocol, baseUrl: configured.baseUrl, apiKey: configured.apiKey,
    costProtection: configured.costProtection,
    contextWindow: modelId === configured.modelId ? configured.contextWindow : undefined,
    pricing: modelId === configured.modelId ? configured.pricing : undefined,
  };
  return { role, connectionId, connection, modelId, model, thinkingLevel };
}

// Resolve once at each handoff. Only the runtime receives connection credentials.
export function resolveRoleRun(store: Store, task: Pick<Task, "id" | "projectId" | "revision" | "verificationId">, id: RoleId, preferences?: SessionPreferences, shell = true) {
  const profile = store.projectRoles(task.projectId);
  const { role, connectionId, connection, modelId, model, thinkingLevel } =
    resolveRoleModel(store, profile.roles.find(item => item.id === id), preferences);
  const skills = store.resolveSkills(role.skillIds, task.projectId);
  const tools = permittedTools(id, role.tools).filter(tool => id !== "worker" || shell || tool !== "bash");
  const record: RoleRun = {
    id: randomUUID(), role: id, taskId: task.id, status: "running", startedAt: now(), model: modelId,
    config: { ...role, connectionId, modelId, thinkingLevel, tools },
    fieldSources: profile.fieldSources[id], skills, connectionName: connection?.name, protocol: model.protocol,
    revision: id === "main" ? task.revision + 1 : task.revision,
  };
  return { record, skills, model };
}
