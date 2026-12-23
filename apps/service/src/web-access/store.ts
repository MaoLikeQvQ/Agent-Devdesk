import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import type { WebAccessSave, WebAccessSettingsView, WebSource } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import { parsePublicUrl } from "./network.js";
import { publicText } from "./privacy.js";

const fields = {
  revision: z.number().int().nonnegative(),
  mode: z.enum(["auto", "always", "off"]),
  provider: z.enum(["none", "exa-mcp", "searxng", "tavily", "exa"]),
};
const key = z.string().trim().regex(/^[\x21-\x7e]{1,2048}$/);
const saveSchema = z.strictObject({
  ...fields, searxngUrl: z.string().trim().max(1024).optional(), apiKey: key.nullish(),
});
const storedSchema = z.strictObject({
  ...fields, searxngUrl: z.string(), tavily: key.or(z.literal("")), exa: key.or(z.literal("")),
});
export type Settings = z.infer<typeof storedSchema>;
const defaults: Settings = { revision: 0, mode: "auto", provider: "none", searxngUrl: "", tavily: "", exa: "" };
const scopeId = z.string().trim().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/);
export const sourceScope = z.strictObject({ sessionId: scopeId, projectId: scopeId.nullish() });
export type SourceScope = z.infer<typeof sourceScope>;

export function view(config: Settings): WebAccessSettingsView {
  const { revision, mode, provider, searxngUrl, tavily, exa } = config;
  const hasKey = { tavily: Boolean(tavily), exa: Boolean(exa) };
  const configured = provider === "exa-mcp" || (provider === "searxng" ? Boolean(searxngUrl) : provider !== "none" && hasKey[provider]);
  return { revision, mode, provider, searxngUrl, hasKey, searchReady: mode !== "off" && configured };
}

function endpoint(raw: string, keys: string[]) {
  if (!raw) return "";
  const url = parsePublicUrl(raw);
  if (url.protocol !== "https:" || url.search || url.hash)
    throw new AppError(400, "WEB_ENDPOINT", "SearXNG 需要公开的 HTTPS 地址，不允许查询参数和片段");
  publicText(url.href, keys, true);
  const base = url.pathname.replace(/\/+$/, "");
  url.pathname = base.endsWith("/search") ? base : base + "/search";
  return url.href;
}

export class WebAccessStore {
  private readonly db: Database.Database;

  constructor(data: string) {
    const dir = join(data, "web-access");
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const invalid = () => new AppError(503, "WEB_SETTINGS", "联网配置必须使用独立的本机目录和文件");
    if (!lstatSync(dir).isDirectory()) throw invalid();
    const path = join(dir, "web.sqlite");
    const file = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      const info = fstatSync(file);
      if (!info.isFile() || info.nlink !== 1) throw invalid();
      fchmodSync(file, 0o600);
    } finally { closeSync(file); }
    this.db = new Database(path);
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id = 1), value TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS sources (id INTEGER PRIMARY KEY, project TEXT NOT NULL, session TEXT NOT NULL, " +
      "title TEXT NOT NULL, url TEXT NOT NULL, retrievedAt TEXT NOT NULL, tool TEXT NOT NULL, provider TEXT NOT NULL);" +
      "CREATE INDEX IF NOT EXISTS source_scope ON sources(project,session,id)"
    );
  }

  read(): Settings {
    const row = this.db.prepare("SELECT value FROM settings WHERE id = 1").get() as { value: string } | undefined;
    if (!row) return { ...defaults };
    try { return storedSchema.parse(JSON.parse(row.value)); }
    catch { throw new AppError(503, "WEB_SETTINGS", "无法读取联网配置，请检查本机配置文件"); }
  }

  save(input: WebAccessSave) {
    const parsed = saveSchema.safeParse(input);
    if (!parsed.success) throw new AppError(400, "WEB_SETTINGS", "请检查联网设置，密钥不能包含空格或换行");
    const { provider, mode, revision, searxngUrl, apiKey } = parsed.data;
    return this.db.transaction(() => {
      const old = this.read();
      if (revision !== old.revision) throw new AppError(409, "WEB_STALE", "联网设置已更新，请重新加载后再保存");
      const next = { ...old, provider, mode, revision: revision + 1 };
      if (apiKey !== undefined) {
        if (provider !== "tavily" && provider !== "exa") throw new AppError(400, "WEB_KEY", "当前提供方不接受密钥");
        next[provider] = apiKey ?? "";
      }
      if (searxngUrl !== undefined) next.searxngUrl = endpoint(searxngUrl, [next.tavily, next.exa]);
      if (mode === "always" && !view(next).searchReady)
        throw new AppError(400, "WEB_MISSING", "优先联网需要先配置搜索服务");
      this.db.prepare("INSERT OR REPLACE INTO settings VALUES (1, ?)").run(JSON.stringify(next));
      return next;
    })();
  }

  add({ projectId, sessionId }: SourceScope, items: WebSource[]) {
    if (!items.length) return;
    this.db.transaction(() => {
      const insert = this.db.prepare("INSERT INTO sources (project,session,title,url,retrievedAt,tool,provider) VALUES (?,?,?,?,?,?,?)");
      for (const { title, url, retrievedAt, tool, provider } of items.toReversed()) {
        insert.run(projectId ?? "", sessionId, title, url, retrievedAt, tool, provider);
      }
      this.db.prepare("DELETE FROM sources WHERE project = ? AND session = ? AND id <= " +
        "(SELECT id FROM sources WHERE project = ? AND session = ? ORDER BY id DESC LIMIT 1 OFFSET 100)")
        .run(projectId ?? "", sessionId, projectId ?? "", sessionId);
      this.db.prepare("DELETE FROM sources WHERE id <= (SELECT id FROM sources ORDER BY id DESC LIMIT 1 OFFSET 3000)").run();
    })();
  }

  list({ projectId, sessionId }: SourceScope) {
    return this.db.prepare("SELECT title,url,retrievedAt,tool,provider FROM sources " +
      "WHERE project = ? AND session = ? ORDER BY id DESC").all(projectId ?? "", sessionId) as WebSource[];
  }

  clear({ projectId, sessionId }: SourceScope) {
    this.db.prepare("DELETE FROM sources WHERE project = ? AND session = ?").run(projectId ?? "", sessionId);
  }

  close() { this.db.close(); }
}
