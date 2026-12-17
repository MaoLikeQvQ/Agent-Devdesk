import type Database from "better-sqlite3";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import type { UsageSummary } from "@agent-devdesk/contracts";
import { meteredUsage, type MeteredUsage } from "../agent/model-usage.js";

export class UsageStore {
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS model_usage (
      id TEXT PRIMARY KEY,
      recorded_at TEXT NOT NULL,
      tokens INTEGER NOT NULL,
      estimated_usd REAL
    )`);
  }

  record = (usage: MeteredUsage) => {
    this.db.prepare("INSERT INTO model_usage (id, recorded_at, tokens, estimated_usd) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET estimated_usd=excluded.estimated_usd WHERE model_usage.estimated_usd IS NULL AND excluded.estimated_usd IS NOT NULL")
      .run(usage.id, usage.timestamp, usage.tokens, usage.usd);
  };

  summary(now = new Date()): UsageSummary {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    const startIso = start.toISOString();
    const endIso = end.toISOString();

    return this.db.prepare(`SELECT COALESCE(SUM(tokens), 0) AS totalTokens,
      COALESCE(SUM(CASE WHEN recorded_at >= ? AND recorded_at < ? THEN tokens END), 0) AS todayTokens,
      SUM(estimated_usd) AS estimatedUsd,
      SUM(CASE WHEN recorded_at >= ? AND recorded_at < ? THEN estimated_usd END) AS todayEstimatedUsd,
      COALESCE(SUM(CASE WHEN estimated_usd IS NULL THEN tokens END), 0) AS unpricedTokens
      FROM model_usage`).get(startIso, endIso, startIso, endIso) as UsageSummary;
  }

  async restoreFromSessions(directory: string, signal: AbortSignal) {
    const tasks = await directoryEntries(directory);
    for (const taskDir of tasks) {
      if (!taskDir.isDirectory()) continue;
      const taskPath = join(directory, taskDir.name);
      for (const runDir of await directoryEntries(taskPath)) {
        if (!runDir.isDirectory()) continue;
        const runPath = join(taskPath, runDir.name);
        for (const file of await directoryEntries(runPath)) {
          signal.throwIfAborted();
          if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
          const content = await readFile(join(runPath, file.name), { encoding: "utf8", signal });
          const [header, ...entries] = parseSessionEntries(content);
          if (header?.type !== "session" || typeof header.id !== "string") continue;
          this.db.transaction(() => {
            for (const entry of entries) {
              if (!entry || entry.type === "session") continue;
              const usage = meteredUsage(header.id, entry);
              if (usage) this.record(usage);
            }
          })();
        }
      }
    }
  }
}

async function directoryEntries(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
