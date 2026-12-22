import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { effectiveHarness, roleMemoryEntry, visibleMemories } from "../resources/resources.js";
import { AppError } from "../domain/domain.js";
import { projectConfig, type ServerConfig } from "../engine/config.js";
import { KnowledgeService } from "../engine/knowledge.js";
import type { WorkspaceMessage } from "../engine/knowledge-events.js";
import { MemoryService } from "../engine/memory.js";
import { ModelSettingsStore } from "../engine/model-settings.js";
import { createModelTransport } from "../engine/model-transport.js";
import type { ProjectRuntimeManager } from "../engine/project-runtime.js";
import { Store as EngineStore } from "../engine/store.js";
import type { Store } from "../storage/store.js";

// Keep the original chat authoritative. The learning queue stores only a pair
// of IDs and rechecks their common session and project before every use.
function workspaceMessage(store: Store, projectId: string | null): WorkspaceMessage {
  const read = store.db.prepare(`
    SELECT u.owner sessionId, json_extract(u.body,'$.text') content,
      json_extract(u.body,'$.createdAt') createdAt
    FROM records u JOIN records r ON r.kind='chat' AND r.owner=u.owner AND r.rowid>u.rowid
    JOIN records s ON s.kind='session' AND s.id=u.owner
    WHERE u.kind='chat' AND u.id=? AND r.id=? AND json_extract(s.body,'$.projectId') IS ?
      AND json_extract(s.body,'$.target')='main' AND json_extract(u.body,'$.role')='user'
      AND json_extract(r.body,'$.role')='assistant' AND json_extract(r.body,'$.activity.interrupted') IS NOT 1
      AND json_extract(u.body,'$.taskId') IS NULL AND json_extract(r.body,'$.taskId') IS NULL
  `);
  return id => {
    const [,user,reply] = id.split(":");
    if (!user || !reply || !store.db.open) return;
    return read.get(user, reply, projectId) as ReturnType<WorkspaceMessage>;
  };
}

function prepareDirectory(path: string) {
  for (const dir of [dirname(path), path]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (realpathSync.native(dir) !== dir || !lstatSync(dir).isDirectory())
      throw new AppError(409, "PROJECT_DATA_UNAVAILABLE", "记忆目录不是独立的受管目录");
  }
  for (const file of ["pidone.sqlite", "memory.sqlite", "knowledge.sqlite"]) {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const info = lstatSync(join(path, file + suffix), { throwIfNoEntry: false });
      if (info && !info.isFile()) throw new AppError(409, "PROJECT_DATA_UNAVAILABLE", "记忆文件不可用");
    }
  }
}

// Ordinary folders and old chats have no task scheduler. A project starts
// with the same reserved ID and takes over these SQLite files exclusively.
export class WorkspaceMemories {
  private readonly idle = new Map<string, { memory: MemoryService; projectId: string | null; close(): void }>();
  private readonly transport = createModelTransport();

  constructor(private store: Store, private projects: ProjectRuntimeManager) {}

  bind(config: ServerConfig, projectId: string | undefined) {
    this.release(config.projectId!);
    if (projectId) this.connect(config, projectId);
  }

  private connect(config: ServerConfig, projectId: string | null) {
    config.workspaceMessage = workspaceMessage(this.store, projectId);
    if (!projectId) return;
    // The original records stay authoritative, including disables and revocations.
    config.workspaceMemories = target => {
      const origin = { projectId, target };
      return visibleMemories(this.store, origin, effectiveHarness(this.store, origin))
        .map(entry => ({ ...roleMemoryEntry(entry), id: "M-legacy-" + entry.id }));
    };
  }

  remove(projectId: string) {
    for (const [id, handle] of this.idle) if (handle.projectId === projectId) this.release(id);
  }

  private release(id: string) {
    this.idle.get(id)?.close();
    this.idle.delete(id);
  }

  get(projectId: string | null) {
    const { registry, config: service } = this.projects;
    const path = projectId === null ? join(service.root, "ungrouped") : this.store.project(projectId).path;
    // macOS exposes its temporary directories through /var and /tmp aliases.
    const root = process.platform === "darwin" && /^\/(var|tmp)\//.test(path) ? "/private" + path : path;
    if (projectId !== null && realpathSync.native(path) !== root)
      throw new AppError(409, "PROJECT_BINDING_CHANGED", "项目目录已变化，请重新核对项目");
    const id = registry.memoryScope(root);
    const active = this.projects.runningMemory(id);
    if (active) return active;
    const existing = this.idle.get(id);
    if (existing) return existing.memory;
    const config = projectConfig(service, { id, root });
    this.connect(config, projectId);
    const dir = config.dataDir;
    prepareDirectory(dir);
    const file = join(dir, "pidone.sqlite");
    const source = new EngineStore(lstatSync(file, { throwIfNoEntry: false }) ? file : ":memory:");
    const disposers = [() => source.close()];
    const close = () => { for (const dispose of disposers.reverse()) dispose(); };
    try {
      // Ungrouped conversations share only their own knowledge, never the
      // global role database or arbitrary files on the machine.
      const memory = new MemoryService(join(dir, "memory.sqlite"), projectId ? config.globalMemoryFile! : ":memory:", config.workspaceMemories);
      disposers.push(() => memory.close());
      const modelSettingsStore = new ModelSettingsStore(config.globalModelSettingsFile);
      disposers.push(() => modelSettingsStore.close());
      const knowledge = new KnowledgeService(config, source, {
        config, modelSettingsStore, modelTransport: this.transport,
      }, memory);
      memory.knowledge = knowledge;
      disposers.push(() => knowledge.close());
      this.idle.set(id, { memory, projectId, close });
      return memory;
    } catch (error) {
      close();
      throw error;
    }
  }

  async close() {
    for (const id of this.idle.keys()) this.release(id);
    await this.transport.close();
  }
}
