import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { mediaLimits, type MediaAsset, type MediaScope, type SessionPreferences } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import { attachmentPath } from "../engine/attachments.js";
import type { ProjectRuntimeManager, ProjectLease } from "../engine/project-runtime.js";
import type { Store } from "../storage/store.js";
import { resolveRoleModel } from "../workflow/role-run.js";

export type ImageConnection = { baseUrl: string; apiKey: string; protocol: string; connectionId?: string };

/** Server-only snapshot. Do not put credentials on the scope, tool definitions or persisted jobs. */
export function connectionForImages(model: ImageConnection | undefined, connectionId?: string): ImageConnection | undefined {
  if (!model) return;
  const { baseUrl, apiKey, protocol } = model;
  return { baseUrl, apiKey, protocol, connectionId };
}

export interface MediaAccess {
  validate(scope: MediaScope): void;
  imageConnection?(scope: MediaScope): ImageConnection | undefined;
  attachments?(scope: MediaScope): MediaAsset[];
  latestUserImageIds?(scope: MediaScope): string[];
  readAttachment?(scope: MediaScope, id: string): Buffer;
  protect?(scope: MediaScope, text: string): boolean;
  hold?(scope: MediaScope, cancel: () => void): () => void;
}

const inactive = () => new AppError(409, "MEDIA_SESSION", "当前主会话已切换、归档或停止");
const missing = () => new AppError(404, "MEDIA_ATTACHMENT", "当前会话中的图片不可用");

export function mediaSessionAccess(store: Store, projects: () => ProjectRuntimeManager): MediaAccess {
  function acquire(scope: MediaScope, mutating: boolean) {
    if (!scope.projectId) throw inactive();
    let lease: ProjectLease;
    try { lease = projects().acquire(scope.projectId, mutating); }
    catch { throw inactive(); }
    try {
      const session = lease.runtime.store.session(scope.sessionId);
      if (scope.runtimeId !== lease.runtimeId || session.archived || session.target !== "main") throw inactive();
      return lease;
    } catch {
      lease.release();
      throw inactive();
    }
  }

  function use<T>(scope: MediaScope, read: (lease?: ProjectLease, preferences?: SessionPreferences) => T): T {
    if (scope.runtimeId) {
      const lease = acquire(scope, false);
      try { return read(lease); }
      finally { lease.release(); }
    }
    const session = store.session(scope.sessionId);
    if (session.target !== "main" || session.archived || session.projectId !== scope.projectId) throw inactive();
    if (session.projectId && projects().owns(store.project(session.projectId).path)) throw inactive();
    return read(undefined, session.preferences);
  }

  function attachments(scope: MediaScope, lease?: ProjectLease): MediaAsset[] {
    const rows = lease ? lease.runtime.store.sessionAttachments(scope.sessionId)
      : store.mainDetail(scope.sessionId).messages.flatMap(message => message.attachments ?? []);
    return rows.filter(file => ["image/png", "image/jpeg", "image/webp"].includes(file.mimeType)
      && file.size <= mediaLimits.bytes).map(({ id, name, size, mimeType }) => ({
        id, name, size, mimeType, source: "attachment",
      }));
  }

  return {
    validate(scope) { use(scope, () => {}); },
    // Re-resolve at confirmation time. A changed selection must invalidate the original request.
    imageConnection(scope) {
      return use(scope, (lease, preferences) => {
        if (lease) {
          const config = lease.runtime.factory.modelSettingsStore.read();
          if (!config.defaultModelId) return;
          const id = config.roles.main ?? config.defaultModelId;
          return connectionForImages(config.models.find(model => model.id === id), id);
        }
        const main = store.roles(scope.projectId ?? undefined).find(role => role.id === "main");
        try {
          const { model, connectionId } = resolveRoleModel(store, main, preferences);
          return connectionForImages(model, connectionId);
        } catch (error) {
          if (error instanceof AppError && (error.code === "MODEL_REQUIRED" || error.code === "MODEL_CONNECTION_MISSING")) return;
          throw error;
        }
      });
    },
    attachments(scope) { return use(scope, lease => attachments(scope, lease)); },
    latestUserImageIds(scope) {
      return use(scope, lease => {
        const messages = lease ? lease.runtime.store.messages(scope.sessionId) : store.mainDetail(scope.sessionId).messages;
        const latest = messages.findLast(message => message.role === "user");
        return latest?.attachments?.filter(file => file.mimeType.startsWith("image/")).map(file => file.id) ?? [];
      });
    },
    readAttachment(scope, id) {
      return use(scope, lease => {
        const file = attachments(scope, lease).find(item => item.id === id);
        if (!file) throw missing();
        if (!lease) return store.attachment(id).bytes;
        const path = attachmentPath(lease.runtime.config.dataDir, id);
        if (realpathSync.native(path) !== path) throw missing();
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = fstatSync(fd);
          if (!info.isFile() || info.size !== file.size) throw missing();
          return readFileSync(fd);
        } finally { closeSync(fd); }
      });
    },
    protect(scope, text) {
      return use(scope, lease => {
        const keys = lease ? lease.runtime.factory.modelSettingsStore.read().models.map(item => item.apiKey)
          : [store.model().apiKey, ...store.connections().map(item => item.apiKey)];
        return keys.some(key => key && text.includes(key));
      });
    },
    hold(scope, cancel) {
      if (!scope.runtimeId) return () => {};
      const lease = acquire(scope, true);
      const detach = lease.onStop(cancel);
      return () => { detach(); lease.release(); };
    },
  };
}
