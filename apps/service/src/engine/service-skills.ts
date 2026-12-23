import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { attachmentLimits } from "@agent-devdesk/contracts/engine/contracts.js";
import { fileCreateSchema, fileSaveSchema, globalSkillLoadSchema, resourcePathSchema, skillCreateSchema, skillDeleteSchema, skillImportSchema, targetDeleteSchema } from "@agent-devdesk/contracts/engine/agent-resources.js";
import { bundledNames, bundledSkill } from "../resources/skills.js";
import { AgentResources } from "./agent-resources.js";
import { serviceSkillsDir, type ServiceConfig } from "./config.js";
import type { ProjectAccess } from "./project-runtime.js";

export function registerServiceSkillsRoutes(app: FastifyInstance, config: ServiceConfig, projects: ProjectAccess) {
  const resources = new AgentResources({ globalSkillsDir: serviceSkillsDir(config), globalSkillCache: config.globalSkillCache });
  const params = z.object({ id: z.string().regex(/^S-[a-z0-9]+$/) });
  const id = (request: { params: unknown }) => params.parse(request.params).id;
  const shared = <T extends { roles: unknown; selectionVersion: unknown }>({ roles: _roles, selectionVersion: _version, ...value }: T) => value;
  const changed = () => {
    try { projects.broadcast("skills"); }
    catch (error) { app.log.error({ err: error }, "Skill change notification failed"); }
  };
  // Warm only the shared, read-only catalog. Loading selections via discovered()
  // would hold the SQLite write lock and queue shutdown behind the entire scan.
  const warmup = new AbortController();
  app.addHook("onReady", async () => {
    void config.globalSkillCache?.read(warmup.signal).catch(() => {
      if (!warmup.signal.aborted) app.log.warn("全局技能发现未完成，请刷新");
    });
  });
  app.addHook("preClose", async () => { warmup.abort(); });
  app.addHook("onClose", async () => resources.close());
  app.get("/skills/discovered", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return resources.discovered();
  });
  app.post("/skills/discovered", async request => {
    const input = globalSkillLoadSchema.parse(request.body);
    const result = await resources.loadGlobal(input.ids, input.expectedRevision);
    changed();
    return result;
  });
  app.post("/skills/refresh", async request => {
    z.object({}).strict().parse(request.body ?? {});
    return resources.refreshGlobal();
  });
  app.get("/skills", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return resources.library();
  });
  app.get("/skills/:id", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return shared(await resources.detail(id(request)));
  });
  app.get("/skills/:id/file", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const { path } = z.object({ path: resourcePathSchema }).strict().parse(request.query);
    return resources.readFile(id(request), path);
  });
  app.post("/skills", async request => {
    const result = await resources.createSkill(skillCreateSchema.parse(request.body));
    changed(); return shared(result);
  });
  app.post("/skills/bundled", async request => {
    const { name } = z.strictObject({ name: z.enum(bundledNames) }).parse(request.body);
    const files = [...bundledSkill(name)].map(([path, data]) => ({
      path: name + "/" + path, data: data.toString("base64"),
    }));
    const result = await resources.importSkill(skillImportSchema.parse({ files }));
    changed();
    return shared(result);
  });
  app.post("/skills/import", { bodyLimit: attachmentLimits.requestBytes }, async request => {
    const result = await resources.importSkill(skillImportSchema.parse(request.body));
    changed(); return shared(result);
  });
  app.post("/skills/:id/files", async request => {
    const input = fileCreateSchema.parse(request.body);
    const result = await resources.createFile(id(request), input.path, input.content);
    changed(); return result;
  });
  app.post("/skills/:id/file", async request => {
    const input = fileSaveSchema.parse(request.body);
    const result = await resources.saveFile(id(request), input.path, input.content, input.expectedVersion);
    changed(); return result;
  });
  app.post("/skills/:id/delete", async request => {
    const input = targetDeleteSchema.parse(request.body);
    const result = await resources.deleteTarget(id(request), input.path, input.expectedVersion);
    changed(); return result;
  });
  app.post("/skills/:id/delete-skill", async request => {
    const input = skillDeleteSchema.parse(request.body);
    const result = await resources.deleteSkill(id(request), input.expectedVersion);
    changed(); return result;
  });
}
