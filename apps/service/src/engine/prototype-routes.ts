import type { FastifyInstance, FastifyRequest } from "fastify";
import { basename } from "node:path";
import { z } from "zod";
import { PreviewHost, servedPrototype } from "./prototype-preview.js";
import type { ProjectAccess } from "./project-runtime.js";
import { isPrototypeAddress, isPrototypeSubresource, prototypePath, reviewedPrototypeAddress } from "@agent-devdesk/contracts/engine/prototype.js";
import { fingerprint } from "./prototype-files.js";
import { projectLease, projectRuntime, projectApiPrefix } from "./project-request.js";
import { projectIdSchema } from "@agent-devdesk/contracts/engine/projects.js";
import { AppError } from "./store.js";

type Params = { projectId: string; owner: string; id: string; name: string; "*": string };
const route = "/prototypes/:owner/:id/:name";
const filesRoute = route + "/files/*";
const missing = () =>
  new AppError(404, "PROTOTYPE_UNAVAILABLE", "原型目录或文件不可用");

export function isSandboxedPrototypeRead(request: FastifyRequest): boolean {
  if (
    !["/api", "/api/v2"].some(prefix => request.routeOptions.url === prefix + projectApiPrefix + filesRoute) ||
    (request.method !== "GET" && request.method !== "HEAD")
  ) return false;
  const { projectId, owner, id, name, "*": file } = request.params as Params;
  return (
    projectIdSchema.safeParse(projectId).success &&
    isPrototypeAddress(owner, id, name) &&
    isPrototypeSubresource(file)
  );
}

export function registerPrototypeRoutes(
  app: FastifyInstance, projects: ProjectAccess,
) {
  const previews = new PreviewHost(projects);
  app.addHook("onClose", async () => previews.close());
  function reference(req: FastifyRequest<{ Params: Params }>) {
    const runtime = projectRuntime(req);
    const { owner, id, name } = req.params;
    const path = prototypePath.parse(`${owner}/${id}/attachments/${name}/`);
    const ref =
      owner === "sessions"
        ? runtime.store.prototypeSources(id).refs.get(path)
        : runtime.store.taskPrototype(path);
    if (ref) return ref;
    throw missing();
  }
  function readPrototype(req: FastifyRequest<{ Params: Params }>) {
    const runtime = projectRuntime(req);
    const { owner, id, name } = req.params;
    if (owner === "reviews") {
      const review = reviewedPrototypeAddress(owner, id, name);
      if (!review) throw missing();
      const proposal = runtime.store.reviewProposal(id, review.proposalId);
      const ref = proposal?.review && proposal.prototypes?.[review.index];
      if (!ref) throw missing();
      const files = runtime.prototypeFiles.read(ref);
      if (fingerprint(files) !== proposal.prototypeDigests?.[ref.path])
        throw new AppError(409, "PROPOSAL_CHANGED", `原型工件已变化：${ref.title}，请重新发布提案`);
      return { ref, files };
    }
    const ref = reference(req);
    return { ref, files: runtime.prototypeFiles.read(ref) };
  }

  app.get<{ Params: Params }>(route + "/info", (req, reply) => {
    const runtime = projectRuntime(req);
    const { files } = readPrototype(req);
    return reply.header("Cache-Control", "no-store").send({
      ...(req.params.owner === "tasks" &&
      runtime.store.raw
        .prepare("SELECT id FROM tasks WHERE id=?")
        .get(req.params.id)
        ? { taskId: req.params.id }
        : {}),
      files: files.map((f) => f.name),
      updatedAt: new Date(Math.max(...files.map((f) => f.mtime))).toISOString(),
    });
  });
  app.get<{ Params: Params }>(route + "/source/*", (req, reply) => {
    const file = readPrototype(req).files.find((f) => f.name === req.params["*"]);
    if (!file || !/\.(html|js|css|svg)$/.test(file.name)) throw missing();
    return reply
      .header("Cache-Control", "no-store")
      .send({ text: file.bytes.toString("utf8") });
  });
  app.get<{ Params: Params }>(route + "/archive", (req, reply) => {
    const runtime = projectRuntime(req);
    const { ref, files } = readPrototype(req);
    return reply
      .type("application/zip")
      .header("Cache-Control", "no-store")
      .header(
        "Content-Disposition",
        `attachment; filename="${basename(ref.path)}.zip"`,
      )
      .send(runtime.prototypeFiles.archive(ref, files));
  });
  app.get<{ Params: Params }>(filesRoute, (req, reply) => {
    const file = readPrototype(req).files.find((f) => f.name === req.params["*"]);
    if (!file) throw missing();
    const { headers, body } = servedPrototype(file);
    return reply.headers(headers).send(body);
  });

  app.post<{ Params: Params }>(route + "/render", (req, reply) => {
    const { files } = readPrototype(req);
    reply.header("Cache-Control", "no-store");
    return previews.publish(req.params.projectId, projectLease(req).runtimeId, files);
  });

  app.post("/sessions/:id/previews/:messageId/render", (req, reply) => {
    const { projectId, id, messageId } = z.object({
      projectId: projectIdSchema, id: z.string().regex(/^S-[a-zA-Z0-9-]+$/), messageId: z.string().regex(/^msg-[a-f0-9]+$/),
    }).parse(req.params);
    const { revision, variantId } = z.strictObject({
      revision: z.number().int().positive(), variantId: z.string().min(1).max(80),
    }).parse(req.body);
    const doc = projectRuntime(req).store.visualPreview(id, messageId);
    if (doc.revision !== revision) throw new AppError(409, "PREVIEW_CHANGED", "预览已更新，请重新打开");
    const variant = doc.variants.find(item => item.id === variantId);
    if (!variant || variant.prototype) throw missing();
    const { content, format } = variant;
    // SVG is an image, never an active document in the workbench origin.
    const src = format === "svg" ? "image/svg+xml;base64," + Buffer.from(content).toString("base64")
      : "image/" + format + ";base64," + content;
    const html = format === "html" ? content :
      '<!doctype html><style>body{margin:0}img{display:block;width:100%;height:100vh;object-fit:contain}</style><img alt="" src="data:' + src + '">';
    reply.header("Cache-Control", "no-store");
    return previews.publish(projectId, projectLease(req).runtimeId,
      [{ name: "index.html", bytes: Buffer.from(html), mtime: Date.now() }], true);
  });
}
