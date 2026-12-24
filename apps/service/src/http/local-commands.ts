import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { LocalCommands } from "../local-commands.js";

const params = z.object({ id: z.string().regex(/^[A-Za-z0-9-]+$/), traceId: z.string().uuid() });

export function registerLocalCommands(app: FastifyInstance, prefix: string,
  resolve: (request: FastifyRequest, id: string, traceId: string) => LocalCommands) {
  app.get(prefix + "/:id/commands/:traceId", (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.ip))
      return reply.code(403).send({ message: "命令详情仅限本机查看" });
    const { id, traceId } = params.parse(request.params);
    const { view } = z.object({ view: z.enum(["progress", "live"]).optional() }).parse(request.query);
    const detail = resolve(request, id, traceId).read(id, traceId, view);
    if (!detail) return reply.code(404).send({ message: "未找到本机命令记录" });
    return detail;
  });
}
