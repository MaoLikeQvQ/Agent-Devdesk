export type RoleId = "main" | "taskLead" | "worker";
export type Role = {
  id: RoleId;
  name: string;
  instructions: string;
  modelId?: string;
  connectionId?: string;
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  skillIds: string[];
  harness?: string;
  workerSlots?: 3 | 8;
  extensions: string[];
  tools: Array<"read" | "find" | "grep" | "ls" | "edit" | "write" | "bash">;
  /** Opaque version of the complete settings form, echoed when saving. */
  version?: string;
};
export type RoleField = Exclude<keyof Role, "id" | "version">;
export type RoleSources = Record<RoleField, "global" | "project">;
/** Omit a field to inherit it. Null selects the default connection, model or built-in harness. */
export type RoleOverride = Pick<Role, "id"> & Partial<Pick<Role, Exclude<RoleField, "modelId" | "connectionId" | "harness">>> & {
  modelId?: string | null;
  harness?: string | null;
  connectionId?: string | null;
};
export type ProjectRoles = {
  roles: Role[];
  version: string;
  sources: Record<RoleId, "global" | "project">;
  fieldSources: Record<RoleId, RoleSources>;
  overrides: RoleOverride[];
};
