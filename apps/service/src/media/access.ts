import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { mediaLimits, type MediaAsset, type MediaScope } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import { attachmentPath } from "../engine/attachments.js";
import type { ProjectRuntimeManager, ProjectLease } from "../engine/project-runtime.js";
import type { Store } from "../storage/store.js";

export interface MediaAccess {
  validate(scope: MediaScope): void;
  attachments?(scope: MediaScope): MediaAsset[];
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

  function use<T>(scope: MediaScope, read: (lease?: ProjectLease) => T): T {
    if (scope.runtimeId) {
      const lease = acquire(scope, false);
      try { return read(lease); }
      finally { lease.release(); }
    }
    const session = store.session(scope.sessionId);
    if (session.target !== "main" || session.archived || session.projectId !== scope.projectId) throw inactive();
    if (session.projectId && projects().owns(store.project(session.projectId).path)) throw inactive();
    return read();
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
    attachments(scope) { return use(scope, lease => attachments(scope, lease)); },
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
