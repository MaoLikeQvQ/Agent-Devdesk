import type { ProjectRoles, Role, RoleField, RoleOverride, RoleSources } from "@agent-devdesk/contracts";
import { isDeepStrictEqual } from "node:util";

const fields = ["name", "instructions", "modelId", "connectionId", "thinkingLevel", "skillIds", "harness", "workerSlots", "extensions", "tools"] as const satisfies RoleField[];

// The existing form sends full roles. Only keep differences, including an explicit
// switch from a global model/connection to the application's default.
export function roleDifferences(global: Role[], submitted: Role[], previous: RoleOverride[] = []): RoleOverride[] {
  const overrides: RoleOverride[] = [];
  for (const role of submitted) {
    const base = global.find(item => item.id === role.id)!;
    const old = previous.find(item => item.id === role.id);
    const patch: RoleOverride = { id: role.id };
    for (const field of fields) {
      if (field === "workerSlots" && role.workerSlots === undefined) continue;
      const value = role[field] ?? null;
      const pinned = old && Object.hasOwn(old, field) && isDeepStrictEqual(value, old[field]);
      if (pinned || !isDeepStrictEqual(value, base[field] ?? null)) {
        Object.assign(patch, { [field]: value });
      }
    }
    if (Object.keys(patch).length > 1) overrides.push(patch);
  }
  return overrides;
}

export function resolveRoles(global: Role[], overrides: RoleOverride[], version: string): ProjectRoles {
  const sources = {} as ProjectRoles["sources"];
  const fieldSources = {} as ProjectRoles["fieldSources"];
  const roles = global.map(base => {
    const patch = overrides.find(item => item.id === base.id);
    const role: Role = { ...base, version };
    const origins = {} as RoleSources;
    for (const field of fields) {
      if (patch && Object.hasOwn(patch, field)) {
        origins[field] = "project";
        Object.assign(role, { [field]: patch[field] ?? undefined });
      } else origins[field] = "global";
    }
    sources[base.id] = patch ? "project" : "global";
    fieldSources[base.id] = origins;
    return role;
  });
  return { roles, sources, fieldSources, version, overrides };
}

export function permittedTools(id: Role["id"], tools: Role["tools"]): Role["tools"] {
  return [...new Set(tools)].filter(tool => {
    if (tool === "bash") return id !== "main";
    return true;
  });
}
