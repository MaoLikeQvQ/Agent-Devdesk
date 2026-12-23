import { createHash } from "node:crypto";
import type { Role, TaskEvent } from "@agent-devdesk/contracts/engine/contracts.js";
import type { KnowledgeSource } from "@agent-devdesk/contracts/engine/knowledge.js";
import type Database from "better-sqlite3";
import type { Store as WorkspaceStore } from "../storage/store.js";
import type { Extraction } from "./knowledge-types.js";
import type { Store } from "./store.js";
import { refusesLearning, reviewIntent } from "./knowledge-intent.js";

// Reject the whole source instead of exposing fragments of a multiline secret.
export function sensitive(text: string): boolean {
  return (
    /-----BEGIN [^-]*PRIVATE KEY-----|\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_\w+|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/i.test(
      text,
    ) ||
    /(?:authorization|x-api-key|api[_ -]?key|access[_ -]?key|password|passwd|token|cookie|secret|密钥|密码|令牌|凭据)["']?\s*(?:[=:：]|是|为)\s*\S/i.test(
      text,
    ) ||
    /\bBearer\s+\S+|\b\w{1,20}:\/\/[^\s/:@]+:[^\s/@]+@/i.test(text)
  );
}

interface EventRow {
  seq: number;
  kind: TaskEvent["kind"];
  actorId: string | null;
  sessionId: string | null;
}

export type InputRef = { type: "message"; id: string } | { type: "task"; seq: number; delivery?: true };
export type LearningInput = { source: KnowledgeSource; roles: Role[]; text: string; item?: Extraction };
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

// Only read IDs at admission. In particular, do not copy prompts, execution
// assignments, attachments, tool output or raw check logs to the job database.
export function readEvents(store: Store, cursor: number, enabledAfter: number) {
  const rows = store.raw
    .prepare<[number], EventRow>(
      `
    SELECT seq,kind,actorId,sessionId FROM events e
    WHERE seq > ? AND (
      kind IN ('test','delivery')
      OR (kind='task' AND (
        json_extract(data,'$.workItemStatus') IN ('completed','blocked','failed')
        OR (json_extract(data,'$.task.mergeSha') IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM events prior WHERE prior.taskId=e.taskId AND prior.seq<e.seq AND prior.kind='task'
            AND json_extract(prior.data,'$.task.mergeSha')=json_extract(e.data,'$.task.mergeSha')
        ))
      ))
      OR (kind='agent' AND role='main' AND json_extract(data,'$.execution.status') IN ('completed','failed','paused'))
      OR (kind='message' AND actorId IS NULL AND json_extract(data,'$.message.anchorUserMessageId') IS NOT NULL)
    ) ORDER BY seq LIMIT 64`,
    )
    .all(cursor);
  const refs: InputRef[] = [];
  for (const row of rows) {
    if (row.kind === "test" || row.kind === "task" || row.kind === "delivery") {
      refs.push({ type: "task", seq: row.seq, ...(row.kind === "delivery" && { delivery: true as const }) });
      continue;
    }
    // The actor is reused between runs. Only finalized segments in this run
    // can commit a user turn. A prior queued user ID is not the current one.
    const start = row.actorId
      ? (store.raw
          .prepare<[string, number, number], { seq: number }>(
            `
      SELECT seq FROM events WHERE actorId=? AND seq<? AND seq>? AND kind='agent'
        AND json_extract(data,'$.execution.status') IS NOT NULL ORDER BY seq DESC LIMIT 1
    `,
          )
          .get(row.actorId, row.seq, enabledAfter)?.seq ?? enabledAfter)
      : row.seq - 1;
    const anchors = store.raw
      .prepare<[number, number, string | null, string | null, number], { id: string }>(
        `
      SELECT DISTINCT m.anchorUserMessageId AS id
      FROM events e JOIN messages m ON m.id=json_extract(e.data,'$.message.id')
      WHERE e.seq>? AND e.seq<=? AND e.sessionId=? AND e.actorId IS ?
        AND e.kind='message' AND m.role='assistant' AND m.sessionId=e.sessionId
        AND m.anchorUserMessageId IS NOT NULL
        AND (json_extract(m.replyActivity,'$.status')='completed' OR (e.actorId IS NULL AND m.replyActivity IS NULL))
        AND (SELECT u.seq FROM events u WHERE u.seq<e.seq AND u.seq>? AND u.sessionId=m.sessionId
          AND u.kind='message' AND json_extract(u.data,'$.message.id')=m.anchorUserMessageId ORDER BY u.seq DESC LIMIT 1) IS NOT NULL
    `,
      )
      .all(start, row.seq, row.sessionId, row.actorId, enabledAfter);
    for (const anchor of anchors) refs.push({ type: "message", id: anchor.id });
  }
  const next = rows.length === 64 ? rows.at(-1)!.seq : store.lastSeq;
  return { refs, next, more: rows.length === 64 };
}

export type WorkspaceMessage = (id: string) => { content: string; sessionId: string; createdAt: string } | undefined;

// Keep the original chat authoritative. The learning queue stores only a pair
// of IDs and rechecks their common session and project before every use.
export function workspaceMessage(store: WorkspaceStore, projectId: string | null, verifyBinding = false): WorkspaceMessage {
  const read = store.db.prepare(`
    SELECT u.owner sessionId, json_extract(u.body,'$.text') content,
      json_extract(u.body,'$.createdAt') createdAt
    FROM records u JOIN records r ON r.kind='chat' AND r.owner=u.owner AND r.rowid>u.rowid
    JOIN records s ON s.kind='session' AND s.id=u.owner
    WHERE u.kind='chat' AND u.id=? AND r.id=? AND json_extract(s.body,'$.projectId') IS ?
      AND json_extract(s.body,'$.target')='main' AND json_extract(u.body,'$.role')='user'
      AND json_extract(r.body,'$.role')='assistant' AND json_extract(r.body,'$.activity.interrupted') IS NOT 1
      AND json_extract(u.body,'$.taskId') IS NULL AND json_extract(r.body,'$.taskId') IS NULL
      AND (?=0 OR (
        s.owner=coalesce(json_extract(s.body,'$.projectId'),'') AND json_type(s.body,'$.projectId') IS NOT NULL
        AND json_extract(s.body,'$.taskId') IS NULL AND json_extract(s.body,'$.id')=s.id
        AND json_extract(u.body,'$.id')=u.id AND json_extract(r.body,'$.id')=r.id
        AND json_extract(u.body,'$.sessionId')=s.id AND json_extract(r.body,'$.sessionId')=s.id
        AND NOT EXISTS (SELECT 1 FROM records next WHERE next.kind='chat' AND next.owner=s.id
          AND next.rowid>u.rowid AND next.rowid<r.rowid AND json_extract(next.body,'$.role')='user')
      ))
  `);
  return id => {
    const [, user, reply] = id.split(":");
    if (!user || !reply || !store.db.open) return;
    return read.get(user, reply, projectId, Number(verifyBinding)) as ReturnType<WorkspaceMessage>;
  };
}

export function userTurn(raw: Database.Database | undefined, id: string, workspace?: WorkspaceMessage) {
  const message = id.startsWith("workspace:") ? workspace?.(id) : raw
    ?.prepare<[string], { content: string; sessionId: string }>(
      `
    SELECT m.content,m.sessionId FROM messages m JOIN sessions s ON s.id=m.sessionId
    WHERE m.id=? AND s.target='main' AND m.taskId IS NULL AND m.role='user' AND m.type='normal'
      AND m.proposal IS NULL AND m.replyToQuestionId IS NULL
  `,
    )
    .get(id);
  if (!message || !message.content.trim() || sensitive(message.content)) return;
  return message;
}

export function messageInput(raw: Database.Database | undefined, id: string, workspace?: WorkspaceMessage): LearningInput | undefined {
  const message = userTurn(raw, id, workspace);
  if (!message) return;
  // Never send an explicit opt-out, including the text the user wants ignored,
  // to a second model even when project learning is enabled.
  if (reviewIntent(message.content)) return;
  const text = message.content.trim().slice(0, 12000);
  return {
    source: {
      kind: "message",
      id,
      sessionId: message.sessionId,
      version: digest(message.content),
      label: "主会话 · 用户消息",
    },
    roles: ["main"],
    text,
  };
}

interface Evidence {
  taskId: string;
  taskTitle: string;
  confirmedGoal: string;
  actorId: string | null;
  check: string | null;
  name: string | null;
  result: string | null;
  workStatus: string | null;
  workId: string | null;
  goal: number;
  sha: string | null;
  title: string | null;
}
interface CheckResult {
  name: string;
  codeSha: string;
  goalRevision: number;
  phase: string | null;
  candidateId: string | null;
  deliveryRevision: number | null;
  exitCode: number;
}

// Keep reports task-scoped. Only expose the fact of a recorded merge at
// project scope, never the candidate's private description or raw output.
export function taskInput(raw: Database.Database, seq: number): LearningInput | undefined {
  const event = raw
    .prepare<[number], Evidence>(
      `
    SELECT e.taskId, t.title taskTitle, t.confirmedGoal, e.actorId, json_extract(e.data,'$.check.id') AS "check",
      json_extract(e.data,'$.workItemName') AS name, json_extract(e.data,'$.result') AS result,
      json_extract(e.data,'$.workItemStatus') AS workStatus, json_extract(e.data,'$.workItemId') AS workId,
      coalesce(json_extract(e.data,'$.goalRevision'),json_extract(e.data,'$.task.goalRevision')) AS goal,
      json_extract(e.data,'$.task.mergeSha') AS sha, json_extract(e.data,'$.task.title') AS title
    FROM events e JOIN tasks t ON t.id=e.taskId
    WHERE e.seq=? AND e.kind IN ('task','test') AND t.deletedAt IS NULL
  `,
    )
    .get(seq);
  if (!event || refusesLearning(event.taskTitle + "\n" + event.confirmedGoal)) return;
  const { taskId, actorId, workId, workStatus, sha } = event;
  let title: string, topic: string, text: string, tag: string;
  let outcome: Extraction["outcome"] = "unknown";
  if (event.check) {
    const c = raw
      .prepare<[string, string], CheckResult>(
        `
      SELECT name,codeSha,goalRevision,phase,candidateId,deliveryRevision,exitCode
      FROM checks WHERE id=? AND taskId=?
    `,
      )
      .get(event.check, taskId);
    if (!c || refusesLearning(c.name)) return;
    const result = c.exitCode === 0 ? "通过" : "失败";
    tag = "验收检查";
    topic = "检查 " + c.name.slice(0, 180);
    title = topic + " · " + result;
    text = `${taskId} 目标 v${c.goalRevision}，${c.phase ?? "历史"} 检查 ${event.check}，${c.codeSha}，${c.name} ${result}（退出码 ${c.exitCode}）。`;
    if (c.deliveryRevision != null) text += ` 交付 v${c.deliveryRevision}，候选 ${c.candidateId}。`;
    outcome = c.exitCode === 0 ? "success" : "failure";
  } else if (workId && workStatus && ["completed", "failed", "blocked"].includes(workStatus)) {
    tag = "分工记录";
    topic = "分工 " + (event.name ?? workId).slice(0, 180);
    title = topic + " · " + workStatus;
    text = `${taskId} 目标 v${event.goal}，${workId}，${actorId ?? "未分配"}，${workStatus}。`;
    if (refusesLearning(event.name ?? "") || (typeof event.result === "string" && refusesLearning(event.result))) return;
    if (typeof event.result === "string" && event.result.trim() && !sensitive(event.result))
      text += " 共享报告（未独立验证）：" + event.result.slice(0, 1200);
    // A completed assignment is not proof of a successful check.
    if (workStatus === "failed") outcome = "failure";
  } else if (sha && event.title) {
    tag = "合入记录";
    topic = "项目合入";
    title = "已合入 · " + event.title.slice(0, 180);
    text = `${taskId} 目标 v${event.goal}，已记录合入提交 ${sha}，不代表已部署。`;
  } else return;
  if (sensitive(title + "\n" + text)) return;
  const source: KnowledgeSource = {
    kind: "task",
    id: "event:" + seq,
    attemptId: event.check ? "check:" + event.check : sha ? "merge:" + taskId + ":" + sha : undefined,
    label: taskId + " · " + tag,
    version: digest(text),
    excerpt: text,
    ...(!sha && { taskId }),
  };
  return {
    source,
    roles: ["taskLead"],
    text,
    item: { kind: "case", title, topic, content: text, tags: [tag], quote: text, outcome },
  };
}

export function readLearningInput(store: Store, ref: InputRef, workspace?: WorkspaceMessage) {
  return ref.type === "message" ? messageInput(store.raw, ref.id, workspace) : taskInput(store.raw, ref.seq);
}

export function currentSource(store: Store, source: KnowledgeSource, workspace?: WorkspaceMessage) {
  if (source.kind === "message") {
    const live = messageInput(store.raw, source.id, workspace)?.source;
    return live?.sessionId === source.sessionId && live?.version === source.version;
  }
  if (source.kind !== "task") return true;
  const live = taskInput(store.raw, Number(source.id.replace(/^event:/, "")))?.source;
  return live?.taskId === source.taskId && live?.version === source.version;
}

// Only the final checks named by Store.completeTask qualify. Do not select
// the delivery summary, check output, or the predecessor's implementation.
export function deliveredChecks(raw: Database.Database, seq: number) {
  return raw.prepare<[number], { taskId: string; checkId: string }>(`
    SELECT t.id taskId, c.id checkId
    FROM events e JOIN tasks t ON t.id=e.taskId
    JOIN task_deliveries d ON d.taskId=t.id AND d.revision=json_extract(e.data,'$.deliveryRevision')
    JOIN json_each(e.data,'$.result.checks') ref
    JOIN checks c ON c.id=ref.value AND c.taskId=t.id
    WHERE e.seq=? AND e.kind='delivery' AND t.status='completed' AND t.deletedAt IS NULL
      AND d.isCurrent=1 AND json_extract(d.version,'$.phase')='completed'
      AND json_extract(d.version,'$.goalRevision')=t.goalRevision
      AND json_extract(d.version,'$.candidateSha')=t.mergeSha
      AND json_extract(d.version,'$.application.mergeSha')=t.mergeSha
      AND json_extract(d.version,'$.synchronization.syncedAt') IS NOT NULL
      AND json_extract(t.result,'$.deliveryRevision')=d.revision
      AND json_extract(t.result,'$.mergeSha')=t.mergeSha AND t.mergeSha=t.commitSha
      AND json_extract(t.result,'$.checks')=json_extract(e.data,'$.result.checks')
      AND json_extract(e.data,'$.result.mergeSha')=t.mergeSha
      AND c.goalRevision=t.goalRevision AND c.phase='integrated' AND c.exitCode=0
      AND c.codeSha=t.mergeSha AND c.candidateId=d.candidateId AND c.deliveryRevision=d.revision
  `).all(seq);
}

export function deliveryStillValid(raw: Database.Database, seq: number, source: KnowledgeSource) {
  return deliveredChecks(raw, seq).some(check =>
    check.taskId === source.taskId && "check:" + check.checkId === source.attemptId);
}
