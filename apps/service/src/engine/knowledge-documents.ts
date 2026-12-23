import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { KnowledgeDocument, KnowledgeDocumentInput } from "@agent-devdesk/contracts/engine/knowledge.js";
import { sensitive } from "./knowledge-events.js";
import { digest, KnowledgeIndex } from "./knowledge-index.js";
import type { KnowledgeRow } from "./knowledge-types.js";
import { AppError } from "./store.js";

const unsafe = () => new AppError(400, "KNOWLEDGE_PATH", "仅允许工程内可读取的 Markdown 文件或目录");
const skip = new Set(["node_modules", "target", "dist", "build", "vendor"]);
const maxFile = 1024 * 1024;

function sections(text: string) {
  const out: { title: string; content: string; line: number }[] = [];
  const headings: string[] = [];
  let chunk = "",
    line = 1;
  function flush() {
    if (chunk.trim())
      out.push({ title: headings.filter(Boolean).join(" / ").slice(0, 500), content: chunk.trim(), line });
    chunk = "";
  }
  text.split(/\r?\n/).forEach((s, i) => {
    const header = /^(#{1,6})\s+(.+)/.exec(s);
    if (header) {
      flush();
      headings.length = header[1].length;
      headings[headings.length - 1] = header[2];
    }
    if (chunk.length + s.length > 1500) flush();
    if (!chunk) line = i + 1;
    for (let pos = 0; pos < s.length; pos += 1500) {
      if (pos) {
        flush();
        line = i + 1;
      }
      chunk += s.slice(pos, pos + 1500);
    }
    chunk += "\n";
  });
  flush();
  return out;
}

function checkPath(project: string, path: string) {
  if (!path || isAbsolute(path) || path.includes("\0") || sensitive(path)) throw unsafe();
  const base = realpathSync(project);
  const target = resolve(base, path);
  const rel = relative(base, target);
  let cur = base;
  if (rel)
    for (const part of rel.split(sep)) {
      if (part.startsWith(".") || skip.has(part)) throw unsafe();
      cur = join(cur, part);
      if (lstatSync(cur).isSymbolicLink()) throw unsafe();
    }
  if (realpathSync(target) !== target) throw unsafe();
  return { target, rel: rel || ".", stat: lstatSync(target) };
}

function stamp(stat: { ino: number; size: number; mtimeMs: number; ctimeMs: number }) {
  return digest([stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":"));
}

export function currentDocument(project: string, path: string, version: string) {
  try {
    const { stat } = checkPath(project, path);
    return stat.isFile() && stat.nlink === 1 && stat.size <= maxFile && stamp(stat) === version;
  } catch {
    return false;
  }
}

export class KnowledgeDocuments {
  // Recheck recently displayed sources on a status refresh without traversing
  // a directory or reading document bodies in the foreground.
  private recent = new Map<string, string>();

  refresh() {
    let changed = false;
    for (const [path, version] of this.recent) {
      if (!currentDocument(this.project, path, version)) {
        this.recent.delete(path);
        changed = true;
      }
    }
    if (changed) this.index.changed();
  }

  constructor(
    private readonly index: KnowledgeIndex,
    private readonly project: string,
  ) {
    index.db.exec("CREATE TABLE IF NOT EXISTS knowledge_docs(path TEXT PRIMARY KEY, payload TEXT NOT NULL)");
  }
  list() {
    return this.index.db
      .prepare<[], { payload: string }>("SELECT payload FROM knowledge_docs ORDER BY path")
      .all()
      .map(({ payload }): KnowledgeDocument => JSON.parse(payload));
  }

  valid(row: KnowledgeRow) {
    const valid = currentDocument(this.project, row.topic, row.source.version);
    if (valid) {
      this.recent.delete(row.topic);
      this.recent.set(row.topic, row.source.version);
      if (this.recent.size > 256) this.recent.delete(this.recent.keys().next().value!);
    }
    return valid;
  }

  sync(input: KnowledgeDocumentInput) {
    const { index } = this;
    const saved = this.list().find((d) => d.path === input.path);
    if (input.action === "remove") {
      index.db.transaction(() => {
        for (const row of index.byOrigin(input.path)) if (row.kind === "document") index.remove(row);
        index.db.prepare("DELETE FROM knowledge_docs WHERE path=?").run(input.path);
        index.changed();
      })();
      return;
    }
    let root;
    try {
      root = checkPath(this.project, input.path);
    } catch {
      if (!saved) throw unsafe();
    }
    const path = root?.rel ?? input.path;
    if (root && !root.stat.isDirectory() && !/\.md(x|own)?$/i.test(path)) throw unsafe();
    const files: KnowledgeRow[] = [];
    let skipped = 0,
      bytes = 0,
      visited = 0;
    const walk = (name: string) => {
      if (++visited > 2000 || files.length >= 12000 || bytes > 12 * maxFile) {
        skipped++;
        return;
      }
      try {
        const { target, rel, stat } = checkPath(this.project, name);
        if (stat.isDirectory()) {
          for (const entry of readdirSync(target, { withFileTypes: true })) {
            if (entry.isSymbolicLink() || entry.name.startsWith(".") || skip.has(entry.name)) {
              skipped++;
              continue;
            }
            if (entry.isDirectory() || /\.md(x|own)?$/i.test(entry.name)) walk(join(rel, entry.name));
          }
          return;
        }
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxFile) {
          skipped++;
          return;
        }
        bytes += stat.size;
        const text = readFileSync(target, "utf8");
        if (text.includes("\0") || sensitive(text)) {
          skipped++;
          return;
        }
        const version = stamp(stat);
        for (const part of sections(text)) {
          if (files.length >= 12000) {
            skipped++;
            break;
          }
          const key = digest(
            JSON.stringify([path, rel, part.line, part.content, part.title, version, [...input.roles].sort()]),
          );
          files.push({
            id: "KD-" + key,
            fingerprint: key,
            version: 1,
            kind: "document",
            roles: input.roles,
            tags: [],
            topic: rel,
            title: part.title || rel,
            content: part.content,
            status: "active",
            source: { kind: "document", id: path, label: rel + " · L" + part.line, version },
            updatedAt: "",
          });
        }
      } catch {
        skipped++;
      }
    };
    if (root) walk(path);
    const doc: KnowledgeDocument = {
      path,
      allowAnswer: input.allowAnswer ?? false,
      roles: input.roles,
      indexed: files.length,
      skipped,
      updatedAt: new Date().toISOString(),
      error: !root ? "资料源已不可用" : skipped ? "已跳过隐藏路径、链接、敏感内容或超限文件" : undefined,
    };
    index.db.transaction(() => {
      const keys = new Set(files.map((f) => f.id));
      for (const row of index.byOrigin(path)) if (row.kind === "document" && !keys.has(row.id)) index.remove(row);
      for (const row of files) if (!index.get(row.id)) index.put(row, false);
      index.db.prepare("INSERT OR REPLACE INTO knowledge_docs VALUES(?,?)").run(path, JSON.stringify(doc));
      index.changed();
    })();
  }
}
