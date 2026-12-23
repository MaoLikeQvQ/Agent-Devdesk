import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { mediaLimits, mediaRequestSchema, mediaScopeSchema, mediaSettingsChangeSchema } from "@agent-devdesk/contracts";
import type { MediaService } from "./index.js";

const session = z.strictObject({ scope: mediaScopeSchema });
const item = session.extend({ id: z.string().min(1).max(160) });
const upload = session.extend({
  name: z.string().trim().min(1).max(255).regex(/^[^/\\\x00-\x1f\x7f]+$/),
  data: z.string().min(1).max(Math.ceil(mediaLimits.bytes / 3) * 4),
});
const create = session.extend({ input: mediaRequestSchema });
const prefer = session.extend({ modelRef: z.string().uuid().optional() });
const remove = item.extend({ kind: z.enum(["job", "upload"]) });

export function registerMediaRoutes(app: FastifyInstance, service: MediaService, local: (request: FastifyRequest) => void) {
  app.addHook("onClose", () => service.close());
  app.get("/api/media/settings", () => service.settings());
  app.put("/api/media/settings", request => {
    local(request);
    return service.configure(mediaSettingsChangeSchema.parse(request.body));
  });
  app.post("/api/media/session", request => service.session(session.parse(request.body).scope));
  app.post("/api/media/activity", request => service.activity(session.parse(request.body).scope));
  app.post("/api/media/prefer", request => {
    local(request);
    const { scope, modelRef } = prefer.parse(request.body);
    service.prefer(scope, modelRef);
    return { ok: true };
  });
  app.post("/api/media/upload", { bodyLimit: 17 * 1024 * 1024 }, request => {
    local(request);
    const { scope, name, data } = upload.parse(request.body);
    return service.upload(scope, name, data);
  });
  app.post("/api/media/file", (request, reply) => {
    const { scope, id } = item.parse(request.body);
    const { asset, bytes } = service.file(scope, id);
    return reply.type(asset.mimeType).header("Cache-Control", "private, no-store")
      .header("X-Content-Type-Options", "nosniff").send(bytes);
  });
  app.post("/api/media/jobs", request => {
    local(request);
    const { scope, input } = create.parse(request.body);
    return service.create(scope, input, "user").job;
  });
  app.post("/api/media/confirm", request => {
    local(request);
    const { scope, id } = item.parse(request.body);
    return service.confirm(scope, id);
  });
  app.post("/api/media/cancel", request => {
    local(request);
    const { scope, id } = item.parse(request.body);
    service.cancel(scope, id);
    return { ok: true };
  });
  app.post("/api/media/remove", request => {
    local(request);
    const { scope, id, kind } = remove.parse(request.body);
    service.remove(scope, id, kind);
    return { ok: true };
  });
}
