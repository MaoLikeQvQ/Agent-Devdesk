import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError, RoleConfig, roles } from "../domain/domain.js";
import { resolveHarness } from "../agent/harness.js";
import type { RoleOverride } from "@agent-devdesk/contracts";
import type { Store } from "../storage/store.js";

const projectPath = z.object({ id: z.string().uuid() });
const version = z.string().min(1).max(200);
const role = RoleConfig.extend({ version: version.optional() });
const override = RoleConfig.partial().extend({
  id: RoleConfig.shape.id,
  connectionId: RoleConfig.shape.connectionId.nullable(),
  harness: RoleConfig.shape.harness.nullable(),
  modelId: RoleConfig.shape.modelId.nullable(),
}).strict().refine(item => Object.keys(item).length > 1, "请指定要覆盖的字段");
function unique(items: { id: string }[]) {
  return new Set(items.map(item => item.id)).size === items.length;
}
const fullForm = z.object({
  roles: z.array(role).max(roles.length).refine(unique, "角色配置有重复项"),
  version: version.optional(),
}).strict();
const projectForm = z.union([fullForm, z.object({
  overrides: z.array(override).max(roles.length).refine(unique, "角色配置有重复项"),
  version,
}).strict()]);

function validatePackages(roles: RoleOverride[]) {
  for (const role of roles) {
    if (role.workerSlots !== undefined && role.id !== "worker") {
      throw new AppError(400, "WORKER_SLOTS_INVALID", "只有 Worker 可设置并发数");
    }
    resolveHarness({ id: role.id, harness: role.harness ?? undefined, extensions: role.extensions ?? [] });
  }
}

export function registerRoleRoutes(app: FastifyInstance, store: Store) {
  app.get("/api/roles", () => store.roles());
  app.put("/api/roles", request => {
    const body = fullForm.parse(request.body);
    if (body.roles.length !== roles.length) throw new AppError(400, "ROLES_REQUIRED", "需要配置 Main、TaskLead 和 Worker");
    validatePackages(body.roles);
    return store.setRoles(body.roles, undefined, body.version);
  });
  app.get("/api/projects/:id/roles", request => store.projectRoles(projectPath.parse(request.params).id));
  app.put("/api/projects/:id/roles", request => {
    const { id } = projectPath.parse(request.params);
    const body = projectForm.parse(request.body);
    validatePackages("overrides" in body ? body.overrides : body.roles);
    if ("overrides" in body) return store.setOverrides(id, body.overrides, body.version);
    store.setRoles(body.roles, id, body.version);
    return store.projectRoles(id);
  });
}
