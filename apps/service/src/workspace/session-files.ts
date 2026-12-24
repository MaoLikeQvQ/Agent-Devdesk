import { randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { diff } from "node:util";
import type Database from "better-sqlite3";
import type { FileChange, FileDiff } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import { safeEvidencePath } from "../engine/shared-board.js";
import { within } from "./files.js";

const maxBytes = 512 * 1024;
const retentionMs = 30 * 24 * 60 * 60 * 1000;
const denied = () => new AppError(403, "SESSION_FILE_DENIED", "仅允许修改当前项目内的普通文本文件，不能操作敏感文件、链接或受保护的目录");
const conflict = () => new AppError(409, "SESSION_FILE_CHANGED", "文件已被其他操作修改，未覆盖当前内容。请核对差异后重试");
const missing = () => new AppError(404, "SESSION_CHANGE_MISSING", "找不到对应的会话文件变更，记录可能已过期");
const invalid = () => new AppError(422, "SESSION_FILE_INVALID", "仅支持不超过 512 KiB 的 UTF-8 文本文件");

type Change = { path: string; before: string | null; after: string };
type Edit = { oldText: string; newText: string } | { content: string };
type Snapshot = Change & { undone: number; newer: number };
type Listed = FileChange & { undone?: boolean };
type Metadata = FileChange & { created: number; undone: number };

function describe({ path, added, deleted, created, undone }: Metadata): Listed {
  return { path, added, deleted, ...(created ? { untracked: true } : {}), ...(undone ? { undone: true } : {}) };
}

function checked<T>(operation: () => T): T {
  try { return operation(); }
  catch (error) {
    if (error instanceof AppError) throw error;
    throw denied();
  }
}

const reserved = /^(?:openspec|node_modules|\.config|\.docker|\.kube|\.azure|\.pki|\.gitconfig|\.yarnrc(?:\.yml)?|\.pypirc|\.netrc|\.authinfo|id_(?:rsa|dsa|ecdsa|ed25519)|credentials(?:\.json)?|\.credentials|\.secrets?)$/i;
const pathKey = (value: string) => process.platform === "linux" ? value : value.normalize().toLowerCase();

function assertText(text: string) {
  if (text.includes("\0") || !text.isWellFormed() || Buffer.byteLength(text) > maxBytes) throw invalid();
}

// Keep line endings in the comparison, including the distinction between an empty and a missing file.
function lines(text: string | null): string[] {
  return text?.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function changes({ before, after }: Change) {
  const a = lines(before), b = lines(after);
  let first = 0, tail = 0;
  while (first < a.length && a[first] === b[first]) first++;
  while (tail < a.length - first && tail < b.length - first && a[a.length - tail - 1] === b[b.length - tail - 1]) tail++;
  const old = a.slice(first, a.length - tail), next = b.slice(first, b.length - tail);
  // Distant in-place edits should not count all the unchanged lines between
  // them toward the turn's review threshold. Keep the Myers search bounded.
  if (old.length === next.length && old.length > 600) {
    const hunks = [];
    let changed = 0;
    for (let i = 0; i < old.length;) {
      if (old[i] === next[i]) { i++; continue; }
      const start = i;
      while (i < old.length && old[i] !== next[i]) i++;
      changed += i - start;
      hunks.push({ a: first + start, b: first + start, old: old.slice(start, i), next: next.slice(start, i) });
    }
    return { added: changed, deleted: changed, hunks };
  }
  // Avoid diff([], []) which throws on Node 24.
  if (!old.length || !next.length || old.length + next.length > 1200) {
    const hunks = old.length || next.length ? [{ a: first, b: first, old, next }] : [];
    return { added: next.length, deleted: old.length, hunks };
  }
  const entries = diff(old, next);
  const hunks = [];
  let i = 0, j = 0, added = 0, deleted = 0;
  for (let pos = 0; pos < entries.length;) {
    if (entries[pos][0] === 0) { i++; j++; pos++; continue; }
    const startOld = i, startNext = j;
    while (entries[pos]?.[0]) {
      if (entries[pos++][0] === 1) i++;
      else j++;
    }
    deleted += i - startOld;
    added += j - startNext;
    hunks.push({ a: first + startOld, b: first + startNext, old: old.slice(startOld, i), next: next.slice(startNext, j) });
  }
  return { added, deleted, hunks };
}

function* patch(change: Change) {
  const { path, before } = change;
  const { hunks } = changes(change);
  yield `diff --git a/${path} b/${path}\n`;
  if (before === null) yield "new file mode 100644\n";
  if (!hunks.length) return;
  yield (before === null ? "--- /dev/null" : "--- a/" + path) + "\n+++ b/" + path + "\n";
  for (const { a, b, old, next } of hunks) {
    yield `@@ -${a + Number(old.length > 0)},${old.length} +${b + Number(next.length > 0)},${next.length} @@\n`;
    for (const [prefix, group] of [["-", old], ["+", next]] as const) {
      for (const line of group) {
        yield prefix + line;
        if (!line.endsWith("\n")) yield "\n\\ No newline at end of file\n";
      }
    }
  }
}

export function patches(rows: Iterable<Change>): FileDiff {
  let result = "", remaining = maxBytes;
  for (const row of rows) {
    for (const part of patch(row)) {
      const size = Buffer.byteLength(part);
      if (size > remaining) {
        // Truncation may split a UTF-8 character. Drop the partial sequence, never invent bytes.
        const last = new TextDecoder().decode(Buffer.from(part).subarray(0, remaining), { stream: true });
        return { diff: result + last, truncated: true };
      }
      remaining -= size;
      result += part;
    }
  }
  if (!result) throw missing();
  return { diff: result };
}

function read(target: string) {
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(target) !== target) throw denied();
  const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = fstatSync(fd);
    if (current.ino !== stat.ino || current.dev !== stat.dev || current.nlink !== 1) throw conflict();
    if (current.size > maxBytes) throw invalid();
    const bytes = readFileSync(fd);
    if (bytes.includes(0) || bytes.length > maxBytes) throw invalid();
    try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw invalid(); }
  } finally { closeSync(fd); }
}

function replace(target: string, expected: string | null, content: string | null) {
  if (content === null) {
    if (read(target) !== expected) throw conflict();
    rmSync(target);
    return;
  }
  const temp = join(dirname(target), ".agent-devdesk-" + randomUUID() + ".tmp");
  try {
    writeFileSync(temp, content, { mode: 0o600, flag: "wx" });
    if (read(target) !== expected) throw conflict();
    if (expected === null) {
      // Publish a new file without replacing an unexpected file created in the meantime.
      linkSync(temp, target);
    } else {
      chmodSync(temp, lstatSync(target).mode & 0o777);
      renameSync(temp, target);
    }
  } finally { rmSync(temp, { force: true }); }
}

export class SessionFiles {
  private protectedRoots: string[];
  constructor(private db: Database.Database, protectedRoots: string[] = []) {
    this.protectedRoots = protectedRoots.flatMap(p => {
      const path = resolve(p);
      try { return [pathKey(path), pathKey(realpathSync(path))]; }
      catch { return [pathKey(path)]; }
    });
    db.exec(`CREATE TABLE IF NOT EXISTS session_file_changes (
      root TEXT NOT NULL, session TEXT NOT NULL, run TEXT NOT NULL, path TEXT NOT NULL,
      before TEXT, after TEXT NOT NULL, added INTEGER NOT NULL, deleted INTEGER NOT NULL,
      undone INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL, PRIMARY KEY(root,session,run,path)
    );
    CREATE INDEX IF NOT EXISTS session_file_changes_updated ON session_file_changes(updated);
    CREATE INDEX IF NOT EXISTS session_file_changes_active ON session_file_changes(root,path) WHERE undone=0`);
    db.prepare("DELETE FROM session_file_changes WHERE updated < ? AND session NOT GLOB 'task/*'").run(Date.now() - retentionMs);
  }

  private target(root: string, path: string) {
    const segments = path.split("/");
    if (!path || path.length > 4096 || !path.isWellFormed() || /[\\:\p{Cc}]/u.test(path) || !safeEvidencePath(path)
      || segments.some(part => reserved.test(part) || /[ .]$/.test(part))) throw denied();
    return checked(() => {
      const { rootPath, target } = within(root, path);
      const key = pathKey(target);
      if (!lstatSync(resolve(root)).isDirectory() || this.protectedRoots.some(p =>
        key === p || key.startsWith(p + sep) || key.startsWith(p + "-"))) throw denied();
      let parent = rootPath;
      for (const part of segments.slice(0, -1)) {
        parent = join(parent, part);
        // A nested repository or linked worktree is a separate project, even beneath this root.
        if (!lstatSync(parent).isDirectory() || lstatSync(join(parent, ".git"), { throwIfNoEntry: false })) throw denied();
      }
      if (realpathSync(parent) !== parent) throw denied();
      return { rootPath, target };
    });
  }

  mkdir(root: string, path: string) {
    const parts = path.split("/");
    for (let depth = 1; depth <= parts.length; depth++) {
      const { target } = this.target(root, parts.slice(0, depth).join("/"));
      const info = lstatSync(target, { throwIfNoEntry: false });
      if (!info) mkdirSync(target);
      else if (!info.isDirectory()) throw denied();
    }
  }

  current(root: string, path: string) {
    const { target } = this.target(root, path);
    return checked(() => read(target));
  }

  async prepare(root: string, path: string, edit: Edit): Promise<Change> {
    const before = this.current(root, path);
    let after: string;
    if ("content" in edit) {
      if (before !== null) throw conflict();
      after = edit.content;
    } else {
      if (before === null) throw missing();
      const index = before.indexOf(edit.oldText);
      if (!edit.oldText || index === -1 || before.lastIndexOf(edit.oldText) !== index)
        throw new AppError(409, "SESSION_EDIT_AMBIGUOUS", "原文必须精准匹配文件中的一个位置，请补充上下文后重试");
      after = before.slice(0, index) + edit.newText + before.slice(index + edit.oldText.length);
      if (after === before) throw new AppError(422, "SESSION_NO_CHANGE", "编辑没有产生变化");
    }
    assertText(after);
    return { path, before, after };
  }

  preview(prepared: Change): FileDiff {
    return patches([prepared]);
  }

  private initial(root: string, sessionId: string, runId: string, { path, before }: Change) {
    const previous = this.rows(root, sessionId, runId, path)[0];
    if (previous && (previous.undone || previous.newer || previous.after !== before)) throw conflict();
    return previous ? previous.before : before;
  }

  projected(root: string, sessionId: string, runId: string, prepared: Change): FileChange {
    const before = this.initial(root, sessionId, runId, prepared);
    const { added, deleted } = changes({ ...prepared, before });
    return { path: prepared.path, added, deleted, ...(before === null ? { untracked: true } : {}) };
  }

  // Preflight the entire batch before touching files. If an I/O error or transaction commit
  // fails, restore only files still matching our write, without touching the Git index.
  private commit(root: string, plan: () => { path: string; from: string | null; to: string | null }[]) {
    const written: { target: string; from: string | null; to: string | null }[] = [];
    try {
      this.db.transaction(() => {
        const writes = plan().map(({ path, from, to }) => {
          const { target } = this.target(root, path);
          if (read(target) !== from) throw conflict();
          return { target, from, to };
        });
        for (const item of writes) {
          replace(item.target, item.from, item.to);
          written.push(item);
        }
      }).immediate();
    } catch (error) {
      let failed = false;
      for (const item of written.reverse()) {
        try { replace(item.target, item.to, item.from); } catch { failed = true; }
      }
      if (failed) throw new AppError(409, "SESSION_ROLLBACK_FAILED", "部分文件已变化，无法完整回退，请核对工作区");
      if (error instanceof AppError) throw error;
      throw new AppError(409, "SESSION_WRITE_FAILED", "写入失败，请核对文件权限和当前工作区");
    }
  }

  async apply(root: string, sessionId: string, runId: string, prepared: Change, signal: AbortSignal) {
    signal.throwIfAborted();
    const { path, before, after } = prepared;
    assertText(after);
    const { rootPath } = this.target(root, path);
    this.commit(rootPath, () => {
      const initial = this.initial(rootPath, sessionId, runId, prepared);
      if (initial === after) {
        this.db.prepare("DELETE FROM session_file_changes WHERE root=? AND session=? AND run=? AND path=?")
          .run(rootPath, sessionId, runId, path);
      } else {
        const { added, deleted } = changes({ path, before: initial, after });
        this.db.prepare(`INSERT INTO session_file_changes(root,session,run,path,before,after,added,deleted,updated)
          VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(root,session,run,path) DO UPDATE SET
          after=excluded.after, added=excluded.added, deleted=excluded.deleted, updated=max(updated+1, excluded.updated)`)
          .run(rootPath, sessionId, runId, path, initial, after, added, deleted, Date.now());
        const usage = this.db.prepare(`SELECT count(*) AS files, sum(coalesce(octet_length(before),0)+octet_length(after)) AS bytes
          FROM session_file_changes WHERE root=? AND session=?`).get(rootPath, sessionId) as { files: number; bytes: number };
        if (usage.files > 512 || usage.bytes > 64 * 1024 * 1024)
          throw new AppError(413, "SESSION_FILE_LIMIT", "当前会话已达到文件快照上限，请另开会话");
      }
      return [{ path, from: before, to: after }];
    });
  }

  private rows(root: string, sessionId: string, runId: string, path?: string) {
    // A later edit can produce identical bytes. Only undo the most recent active edit for each path.
    return this.db.prepare(`SELECT path,before,after,undone,EXISTS (
        SELECT 1 FROM session_file_changes n
        WHERE n.root=c.root AND n.path=c.path AND n.rowid>c.rowid AND n.undone=0
      ) AS newer FROM session_file_changes c
      WHERE root=? AND session=? AND run=? AND (? IS NULL OR path=?) ORDER BY rowid`)
      .all(realpathSync(root), sessionId, runId, path ?? null, path ?? null) as Snapshot[];
  }

  byRun(root: string, sessionId: string) {
    const runs = new Map<string, Listed[]>();
    const rows = this.db.prepare(`SELECT run,path,added,deleted,before IS NULL AS created,undone
      FROM session_file_changes WHERE root=? AND session=? ORDER BY rowid`)
      .all(realpathSync(root), sessionId) as (Metadata & { run: string })[];
    for (const row of rows) {
      const list = runs.get(row.run) ?? [];
      list.push(describe(row));
      runs.set(row.run, list);
    }
    return runs;
  }

  list(root: string, sessionId: string, runId?: string): Listed[] {
    const rows = this.db.prepare(`SELECT path, sum(added) AS added, sum(deleted) AS deleted,
      max(before IS NULL) AS created, max(undone) AS undone FROM session_file_changes
      WHERE root=? AND session=? AND ((? IS NULL AND undone=0) OR run=?) GROUP BY path ORDER BY min(rowid)`)
      .all(realpathSync(root), sessionId, runId ?? null, runId ?? null) as Metadata[];
    return rows.map(describe);
  }

  async diff(root: string, sessionId: string, path: string, runId?: string): Promise<FileDiff> {
    // Session history is a series of actual edits. Intervening user changes never enter the patch.
    const rows = this.db.prepare(`SELECT path,before,after FROM session_file_changes
      WHERE root=? AND session=? AND path=? AND ((? IS NULL AND undone=0) OR run=?) ORDER BY rowid`)
      .iterate(realpathSync(root), sessionId, path, runId ?? null, runId ?? null) as Iterable<Change>;
    return patches(rows);
  }

  async undo(root: string, sessionId: string, runId: string, path?: string) {
    this.undoNow(root, sessionId, runId, path);
  }

  undoNow(root: string, sessionId: string, runId: string, path?: string) {
    const rootPath = realpathSync(root);
    this.commit(root, () => {
      const rows = this.rows(rootPath, sessionId, runId, path).filter(row => !row.undone);
      if (!rows.length) throw missing();
      if (rows.some(row => row.newer)) throw conflict();
      for (const row of rows) this.db.prepare(`UPDATE session_file_changes SET undone=1 WHERE root=? AND session=? AND run=? AND path=?`)
        .run(rootPath, sessionId, runId, row.path);
      return rows.map(row => ({ path: row.path, from: row.after, to: row.before }));
    });
  }
}
