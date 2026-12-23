import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { MediaAsset, MediaJob, MediaScope } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import type { ImageConfig } from "./models.js";

// Stable across runtime restarts. The live runtime ID is checked separately on every access.
export function mediaOwner(scope: MediaScope) {
  return JSON.stringify([scope.runtimeId ? "engine" : "workspace", scope.projectId, scope.sessionId]);
}
type Row = { body: string };
const missing = () => new AppError(404, "MEDIA_MISSING", "当前会话中找不到该素材或生成记录");

export class MediaStore {
  private readonly db: Database.Database;
  constructor(data: string) {
    const dir = join(realpathSync(data), "media");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "media.sqlite");
    if (!lstatSync(dir).isDirectory() || [path, path + "-journal", path + "-wal", path + "-shm"]
        .some(file => lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()))
      throw new AppError(409, "MEDIA_STORE", "媒体目录包含不支持的链接");
    this.db = new Database(path);
    chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS preferences (owner TEXT PRIMARY KEY, model TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, owner TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS jobs_owner ON jobs(owner);
      CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY, owner TEXT NOT NULL, body TEXT NOT NULL, bytes BLOB NOT NULL);
      CREATE INDEX IF NOT EXISTS assets_owner ON assets(owner);
      UPDATE jobs SET body=json_set(body,'$.status','cancelled','$.error','服务已重启，未重试外部请求')
        WHERE json_extract(body,'$.status') IN ('pending','running');
    `);
  }

  close() { this.db.close(); }

  settings(): ImageConfig {
    const row = this.db.prepare("SELECT body FROM settings WHERE id=1").get() as Row | undefined;
    return row ? JSON.parse(row.body) : { models: [], revision: 0 };
  }
  saveSettings(config: ImageConfig) {
    this.db.prepare("INSERT OR REPLACE INTO settings VALUES (1,?)").run(JSON.stringify(config));
  }
  preferred(owner: string) {
    const row = this.db.prepare("SELECT model FROM preferences WHERE owner=?").get(owner) as { model: string } | undefined;
    return row?.model;
  }
  prefer(owner: string, model?: string) {
    if (model) this.db.prepare("INSERT OR REPLACE INTO preferences VALUES (?,?)").run(owner, model);
    else this.db.prepare("DELETE FROM preferences WHERE owner=?").run(owner);
  }
  latestId(owner: string) {
    const row = this.db.prepare("SELECT id FROM jobs WHERE owner=? ORDER BY rowid DESC LIMIT 1").get(owner) as { id: string } | undefined;
    return row?.id;
  }
  history(owner: string): MediaJob[] {
    const rows = this.db.prepare("SELECT body FROM jobs WHERE owner=? ORDER BY rowid DESC").all(owner) as Row[];
    return rows.map(row => JSON.parse(row.body));
  }
  job(owner: string, id: string): MediaJob {
    const row = this.db.prepare("SELECT body FROM jobs WHERE owner=? AND id=?").get(owner, id) as Row | undefined;
    if (!row) throw missing();
    return JSON.parse(row.body);
  }
  add(owner: string, job: MediaJob) {
    this.db.prepare("INSERT INTO jobs VALUES (?,?,?)").run(job.id, owner, JSON.stringify(job));
  }
  update(owner: string, job: MediaJob, bytes?: Buffer) {
    this.db.transaction(() => {
      if (job.asset && bytes) this.saveAsset(owner, job.asset, bytes);
      const result = this.db.prepare("UPDATE jobs SET body=? WHERE owner=? AND id=?").run(JSON.stringify(job), owner, job.id);
      if (!result.changes) throw missing();
    })();
  }
  assets(owner: string): MediaAsset[] {
    const rows = this.db.prepare("SELECT body FROM assets WHERE owner=? ORDER BY rowid DESC").all(owner) as Row[];
    return rows.map(row => JSON.parse(row.body));
  }
  file(owner: string, id: string) {
    const row = this.db.prepare("SELECT body,bytes FROM assets WHERE owner=? AND id=?").get(owner, id) as
      (Row & { bytes: Buffer }) | undefined;
    if (!row) throw missing();
    return { asset: JSON.parse(row.body) as MediaAsset, bytes: row.bytes };
  }
  saveAsset(owner: string, asset: MediaAsset, bytes: Buffer) {
    this.db.prepare("INSERT INTO assets VALUES (?,?,?,?)").run(asset.id, owner, JSON.stringify(asset), bytes);
  }
  remove(owner: string, id: string, kind: "job" | "upload") {
    this.db.transaction(() => {
      if (kind === "job") {
        const job = this.job(owner, id);
        if (job.status === "pending" || job.status === "running")
          throw new AppError(409, "MEDIA_ACTIVE", "请先取消正在处理的请求");
        if (job.asset) this.db.prepare("DELETE FROM assets WHERE owner=? AND id=?").run(owner, job.asset.id);
        this.db.prepare("DELETE FROM jobs WHERE owner=? AND id=?").run(owner, id);
      } else {
        const removed = this.db.prepare("DELETE FROM assets WHERE owner=? AND id=? AND json_extract(body,'$.source')='upload'").run(owner, id);
        if (!removed.changes) throw missing();
      }
    })();
  }
}
