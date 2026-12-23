import type Database from "better-sqlite3";
import { normalize, sep } from "node:path";
import type { KnowledgeDocument } from "@agent-devdesk/contracts/engine/knowledge.js";
import type { Store } from "../storage/store.js";
import { currentDocument } from "./knowledge-documents.js";
import { deliveryStillValid, messageInput, sensitive, taskInput, workspaceMessage } from "./knowledge-events.js";
import { bypassesControls } from "./knowledge-statements.js";
import { workEvidence } from "./work-evidence.js";
import type { KnowledgeRow } from "./knowledge-types.js";

type Environment = {
  db: Database.Database;
  store: Store;
  workspaceId: string | null | undefined;
  root: string;
  engine: () => Database.Database | undefined;
  check: () => void;
};

// No role means user-only, not revoked. Role grants and model permissions
// are independent of user lookup. Fail closed on stale projection metadata.
function current(row: KnowledgeRow, env: Environment, manage = false) {
  const { source } = row;
  if (!source?.id || !source.version || !Number.isSafeInteger(row.version) || row.version < 1 ||
      (row.status !== "active" && row.status !== "conflict" && !(manage && ["pending", "disabled"].includes(row.status))) ||
      !Array.isArray(row.roles) || !row.roles.every(role => role === "main" || role === "taskLead" || role === "worker")) return false;
  const now = Date.now();
  if (!manage && [row.reviewAt, row.expiresAt].some(at => at !== undefined && !(Date.parse(at) > now))) return false;
  const text = [row.title, row.content, row.topic, row.module, row.applicableVersion, ...row.tags, source.excerpt].join("\n");
  if (sensitive([row.id, source.id, source.label, text].join("\n")) || (source.kind === "message" && bypassesControls(text))) return false;
  return !!env.db.prepare(`
    SELECT 1 FROM knowledge k WHERE id=? AND fingerprint=? AND kind=? AND status=? AND task IS ?
      AND roles=? AND origin=? AND json_extract(payload,'$.version')=?
      AND NOT EXISTS (SELECT 1 FROM forgotten f WHERE f.fingerprint=k.fingerprint)
  `).get(row.id, row.fingerprint, row.kind, row.status, source.taskId ?? null,
    JSON.stringify(row.roles), source.id, row.version);
}

function validMessage(row: KnowledgeRow, env: Environment) {
  const { source } = row;
  const { id, sessionId, excerpt } = source;
  if (!sessionId || !excerpt?.trim()) return false;
  const workspace = id.startsWith("workspace:");
  if (workspace && (env.workspaceId === undefined || !/^workspace:[^:]+:[^:]+$/.test(id))) return false;
  if (!workspace && env.workspaceId === null) return false;
  env.check();
  const raw = workspace ? undefined : env.engine();
  const read = workspace && env.workspaceId !== undefined ? workspaceMessage(env.store, env.workspaceId, true) : undefined;
  const input = messageInput(raw, id, read);
  if (!input || input.source.sessionId !== sessionId || input.source.version !== source.version ||
      !input.text.includes(excerpt) || bypassesControls(input.text)) return false;
  if (workspace) return true;

  // Engine knowledge stores the user anchor only. Recheck the completed
  // segment as at learning admission; an unfinished actor reply is not one.
  env.check();
  return !!raw?.prepare(`
    SELECT 1 FROM messages u JOIN sessions s ON s.id=u.sessionId
    JOIN messages r ON r.rowid>u.rowid AND r.sessionId=s.id AND r.anchorUserMessageId=u.id
    WHERE u.id=? AND s.id=? AND s.taskId IS NULL AND r.role='assistant' AND r.taskId IS NULL
      AND (json_extract(r.replyActivity,'$.status')='completed' OR (r.replyActivity IS NULL AND EXISTS (
        SELECT 1 FROM events e WHERE e.kind='message' AND e.sessionId=s.id AND e.actorId IS NULL
          AND e.taskId IS NULL AND json_extract(e.data,'$.message.id')=r.id
          AND json_extract(e.data,'$.message.anchorUserMessageId')=u.id
      ))) LIMIT 1
  `).get(id, sessionId);
}

function validTask(row: KnowledgeRow, env: Environment) {
  const { source } = row;
  if (env.workspaceId === null || row.kind !== "case" || !/^event:\d+$/.test(source.id)) return false;
  if (!source.taskId && !source.attemptId?.startsWith("merge:")) return false;
  env.check();
  const raw = env.engine();
  const input = raw && taskInput(raw, Number(source.id.slice(6)));
  return !!input && input.source.id === source.id && input.source.taskId === source.taskId &&
    input.source.attemptId === source.attemptId && input.source.version === source.version &&
    input.text === source.excerpt && input.item?.outcome === row.outcome;
}

function validDocument(row: KnowledgeRow, env: Environment) {
  const { id, version } = row.source;
  if (env.workspaceId === null || row.source.kind !== "document" || normalize(row.topic) !== row.topic ||
      !/\.md(x|own)?$/i.test(row.topic) || (id !== "." && id !== row.topic && !row.topic.startsWith(id + sep))) return false;
  const value = env.db.prepare("SELECT payload FROM knowledge_docs WHERE path=?").pluck().get(id);
  if (typeof value !== "string") return false;
  const doc: KnowledgeDocument = JSON.parse(value);
  // allowAnswer governs sending document contents to the answer model only.
  if (doc.path !== id || !(doc.indexed > 0) || !Array.isArray(doc.roles) ||
      JSON.stringify([...new Set(doc.roles)].sort()) !== JSON.stringify(row.roles)) return false;
  env.check();
  return currentDocument(env.root, row.topic, version);
}

// A case is always a leaf. Never follow an arbitrary graph of IDs: this
// rejects cycles and prevents a summary from laundering another summary.
function validLeaf(row: KnowledgeRow, env: Environment) {
  if (row.evidence || row.experience || row.autoCheck) return false;
  if (row.kind === "document") return validDocument(row, env);
  switch (row.source.kind) {
    case "manual": return row.kind === "case" || row.source.id === row.id;
    case "message": return validMessage(row, env);
    case "task": return validTask(row, env);
    default: return false;
  }
}

function parentCase(id: string, env: Environment) {
  env.check();
  const value = env.db.prepare("SELECT payload FROM knowledge WHERE id=? AND kind='case' AND status='active'").pluck().get(id);
  if (typeof value !== "string") return;
  const parent: KnowledgeRow = JSON.parse(value);
  if (parent.id === id && parent.kind === "case" && parent.status === "active" && current(parent, env)) return parent;
}

function validExperience(row: KnowledgeRow, env: Environment, manage: boolean) {
  if (row.review) {
    if (env.workspaceId === null || row.kind !== "procedure" || row.autoCheck || row.evidence ||
        row.source.id !== "review:" + row.fingerprint || row.source.kind !== ("turn" in row.review ? "message" : "task")) return false;
    const workspace = env.workspaceId ? { db: env.store.db, projectId: env.workspaceId } : undefined;
    const local = "turn" in row.review ? row.review.turn.startsWith("workspace:") : row.review.scope === "workspace";
    const work = workEvidence({
      knowledge: env.db, engine: local ? undefined : env.engine(), workspace,
      message: workspace ? workspaceMessage(env.store, workspace.projectId, true) : undefined,
    }, row.review);
    return work?.version === row.source.version && work.outcome === row.outcome && work.sessionId === row.source.sessionId;
  }
  if (row.kind !== "procedure" || row.evidence || (row.outcome !== "success" && row.outcome !== "failure") ||
      row.source.kind !== (row.autoCheck ? "task" : "manual")) return false;
  if (row.autoCheck && !manage) {
    const settings = env.db.prepare("SELECT value FROM knowledge_state WHERE key='settings'").pluck().get();
    if (typeof settings !== "string" || JSON.parse(settings)?.shareChecks !== true || !row.roles.includes("taskLead")) return false;
  }
  // Only the separately published lesson is public. The private check must
  // still exist; a manual lesson does not inherit its Agent grants.
  const parent = parentCase(row.source.id, env);
  if (row.deliverySeq !== undefined) {
    const raw = env.engine();
    if (!raw || !parent || !row.autoCheck || !deliveryStillValid(raw, row.deliverySeq, parent.source)) return false;
  }
  return !!parent && parent.source.kind === "task" && !!parent.source.taskId &&
    !!parent.source.attemptId?.startsWith("check:") && (!row.autoCheck || parent.roles.includes("taskLead")) &&
    parent.source.version === row.source.version && parent.outcome === row.outcome && validLeaf(parent, env);
}

/** Called with a fresh authoritative row on selection and again before returning. */
export function validKnowledge(row: KnowledgeRow, env: Environment, mode: "answer" | "manage" = "answer"): boolean {
  env.check();
  if (row.source?.taskId !== undefined || !current(row, env, mode === "manage")) return false;
  if (row.experience) return validExperience(row, env, mode === "manage");
  if (row.kind !== "summary") return validLeaf(row, env);
  if (row.autoCheck || row.source.kind !== "summary" || !Array.isArray(row.evidence) ||
      !row.evidence.length || row.evidence.length > 20) return false;
  return row.evidence.every(ref => {
    const parent = parentCase(ref.id, env);
    return !!parent && parent.version === ref.version && parent.source.taskId === undefined &&
      parent.topic === row.topic && JSON.stringify(parent.roles) === JSON.stringify(row.roles) && validLeaf(parent, env);
  });
}
