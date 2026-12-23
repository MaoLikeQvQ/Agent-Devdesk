import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import {
  piControlsSchema, piServerSchema, type PiRole, type PiScope, type PiUsage, type PiUsageEntry, type PiUsageSummary,
} from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";

export const piVersion = "1.11.0";
export const keyOf = (scope: PiScope) => scope.projectId
  ? (scope.runtimeId ? "engine/" : "workspace/") + scope.projectId : "ungrouped";

const settings = z.strictObject({
  revision: z.number().int().nonnegative(),
  controls: piControlsSchema,
  servers: z.array(piServerSchema).max(16),
});
export type PiProject = z.infer<typeof settings>;

export class PiStore {
  private readonly db: Database.Database;
  constructor(data: string) {
    const dir = join(data, "capabilities");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "tools.sqlite");
    if (!lstatSync(dir).isDirectory() || [path, path + "-wal", path + "-shm", path + "-journal"].some(file => {
      const item = lstatSync(file, { throwIfNoEntry: false });
      return item && (!item.isFile() || item.nlink !== 1);
    })) throw new AppError(409, "PI_STORE", "工具配置目录包含不支持的链接");
    this.db = new Database(path);
    chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS preferences (project TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS credentials (
        project TEXT, server TEXT, kind TEXT, value TEXT NOT NULL, PRIMARY KEY(project,server,kind)
      );
      CREATE TABLE IF NOT EXISTS external_usage (
        id INTEGER PRIMARY KEY, project TEXT NOT NULL, role TEXT NOT NULL, session TEXT, at TEXT, tool TEXT, provider TEXT, model TEXT,
        status TEXT, duration INTEGER, dollars REAL
      );
      CREATE INDEX IF NOT EXISTS external_usage_session ON external_usage(project,session,id);
      CREATE INDEX IF NOT EXISTS external_usage_project ON external_usage(project,id);
    `);
  }

  read(project: string): PiProject {
    const row = this.db.prepare("SELECT value FROM preferences WHERE project = ?").get(project) as {value: string} | undefined;
    return row ? settings.parse(JSON.parse(row.value)) : {
      revision: 0, controls: { cacheWarming: "off", codeRoles: ["main"], webRoles: ["main", "taskLead", "worker"], media: true },
      servers: [],
    };
  }

  save(project: string, expected: number, change: (config: PiProject) => void) {
    return this.db.transaction(() => {
      const config = this.read(project);
      if (config.revision !== expected)
        throw new AppError(409, "TOOLS_STALE", "配置已更新，请重新打开工具设置再保存");
      change(config);
      config.revision++;
      this.db.prepare("INSERT OR REPLACE INTO preferences VALUES (?,?)").run(project, JSON.stringify(settings.parse(config)));
      return config;
    })();
  }

  secret(project: string, server: string, kind: "token" | "oauth" | "catalog") {
    const row = this.db.prepare("SELECT value FROM credentials WHERE project=? AND server=? AND kind=?")
      .get(project, server, kind) as {value: string} | undefined;
    return row?.value;
  }

  writeSecret(project: string, server: string, kind: "token" | "oauth" | "catalog", value: string) {
    this.db.prepare("INSERT OR REPLACE INTO credentials VALUES (?,?,?,?)").run(project, server, kind, value);
  }

  clearSecrets(project: string, server: string) {
    this.db.prepare("DELETE FROM credentials WHERE project=? AND server=?").run(project, server);
  }

  record(project: string, role: PiRole, event: PiUsage) {
    if (!this.db.open) return;
    const { sessionId, tool, provider, model, durationMs, costUsd, status } = event;
    const cost = costUsd != null && Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : null;
    this.db.prepare(`INSERT INTO external_usage (project,role,session,at,tool,provider,model,status,duration,dollars)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(project, role, sessionId, new Date().toISOString(), tool.slice(0, 96), provider.slice(0, 96), model?.slice(0, 128) ?? null,
        status, Math.max(0, Math.round(durationMs)), cost);
  }

  usage(project: string, session?: string): PiUsageSummary {
    const args = session ? [project, session] : [project];
    const clause = session ? "project=? AND session=?" : "project=?";
    const rows = this.db.prepare(`SELECT role, session AS sessionId,at,tool,provider,model,status,duration AS durationMs,dollars AS costUsd
      FROM external_usage WHERE ${clause} ORDER BY id DESC LIMIT 50`).all(...args) as PiUsageEntry[];
    const total = this.db.prepare(`SELECT count(*) AS count,coalesce(sum(dollars),0) AS costUsd,count(*)-count(dollars) AS unpriced
      FROM external_usage WHERE ${clause}`).get(...args) as PiUsageSummary["total"];
    return { usage: rows.map(row => ({ ...row, costUsd: row.costUsd ?? undefined, model: row.model ?? undefined })), total };
  }

  close() { this.db.close(); }
}
