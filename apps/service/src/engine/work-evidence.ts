import type Database from "better-sqlite3";
import type { Task, Check } from "@agent-devdesk/contracts";
import type { EditRun } from "@agent-devdesk/contracts/engine/session-edits.js";
import { deliveredChecks, sensitive, taskInput, userTurn, type WorkspaceMessage } from "./knowledge-events.js";
import { refusesLearning, reviewGoal } from "./knowledge-intent.js";
import { bypassesControls } from "./knowledge-statements.js";
import { digest } from "./knowledge-index.js";

export type WorkspaceReview = { db: Database.Database; projectId: string };
export type WorkSources = {
  knowledge: Database.Database;
  engine?: Database.Database;
  workspace?: WorkspaceReview;
  message?: WorkspaceMessage;
};
export type TaskRef = { scope: "workspace" | "engine"; taskId: string; goalRevision: number };
export type WorkRef = TaskRef | { turn: string };
export type WorkReport = { title: string; content: string };
export type WorkEvidence = {
  title: string;
  facts: WorkReport[];
  verification: string;
  outcome: "success" | "failure" | "unknown";
  version: string;
  sessionId?: string;
};

type WorkTask = {
  title: string; goal: string; sessionId: string | null; goalRevision: number;
  status: string; merged: string | null; summary: string | null; deliveryRevision: number | null;
  workspace?: Task;
};

export function readWorkTask(sources: WorkSources, scope: TaskRef["scope"], taskId: string): WorkTask | undefined {
  if (scope === "engine") {
    return sources.engine?.prepare<[string], WorkTask>(`
      SELECT title, confirmedGoal goal, originMainSessionId sessionId, goalRevision, status, mergeSha merged,
        json_extract(result,'$.summary') summary, json_extract(result,'$.deliveryRevision') deliveryRevision
      FROM tasks WHERE id=? AND deletedAt IS NULL`).get(taskId);
  }
  const workspace = sources.workspace;
  if (!workspace) return;
  const body = workspace.db.prepare(`SELECT body FROM records WHERE kind='task' AND id=? AND owner=?
    AND json_extract(body,'$.projectId')=owner AND json_extract(body,'$.id')=id`)
    .pluck().get(taskId, workspace.projectId);
  if (typeof body !== "string") return;
  const task: Task = JSON.parse(body);
  return {
    title: task.title, goal: task.goal, sessionId: task.originMainSessionId ?? null, goalRevision: task.goalVersion ?? 1,
    status: task.status, merged: task.mergeSha ?? null, summary: null, deliveryRevision: null, workspace: task,
  };
}

export const prohibited = (value: string) => sensitive(value) || refusesLearning(value) || bypassesControls(value);
const compact = (value: string, length: number) => value.trim().replace(/\s+/gu, " ").slice(0, length);

// Select only the public result fields. Never read a check output, shell arguments,
// a file snapshot or a private assignment to construct the learning prompt.
function publicReport(value: string | null | undefined) {
  if (!value || prohibited(value)) return;
  const safe = value.replace(/```[\s\S]*?(?:```|$)/gu, " ")
    .split(/\r?\n/u).filter(line => !/\/(?:Users|home|private|tmp|var)\/|[A-Za-z]:\\|(?:https?|file):\/\/|data:[^\s]+;base64,/i.test(line));
  return compact(safe.join(" "), 1500) || undefined;
}

function engineReports(raw: Database.Database, ref: TaskRef, task: WorkTask, knowledge: Database.Database) {
  const rows = raw.prepare<[string, number], { id: string; name: string; passed: number }>(`
    SELECT id,name,exitCode=0 passed FROM checks WHERE taskId=? AND goalRevision=? ORDER BY rowid DESC LIMIT 40
  `).all(ref.taskId, ref.goalRevision).reverse();
  const reports = raw.prepare<[string, number], { seq: number; result: string; failed: number }>(`
    SELECT seq, json_extract(data,'$.result') result, json_extract(data,'$.workItemStatus')<>'completed' failed
    FROM events WHERE taskId=? AND kind='task' AND json_extract(data,'$.goalRevision')=?
      AND json_extract(data,'$.workItemStatus') IN ('completed','blocked','failed')
      AND json_type(data,'$.result')='text' ORDER BY seq DESC LIMIT 8
  `).all(ref.taskId, ref.goalRevision).reverse();
  const delivery = task.deliveryRevision == null ? undefined : raw.prepare(`SELECT seq FROM events
    WHERE taskId=? AND kind='delivery' AND json_extract(data,'$.deliveryRevision')=? ORDER BY seq DESC LIMIT 1`)
    .pluck().get(ref.taskId, task.deliveryRevision);
  const verified = typeof delivery === "number" ? deliveredChecks(raw, delivery) : [];
  // An explicit withdrawal of a task case also covers reviews derived from it.
  const excluded = knowledge.prepare(`SELECT 1 FROM forgotten WHERE fingerprint=@fingerprint
    UNION ALL SELECT 1 FROM knowledge WHERE fingerprint=@fingerprint AND (status<>'active'
      OR id IN (SELECT id FROM knowledge_edits))`);
  const blocked = (parts: string[]) => !!excluded.get({ fingerprint: digest(JSON.stringify(parts)) });
  if (rows.some(c => blocked(["task", ref.taskId, "check:" + c.id]))) return;
  for (const report of reports) {
    const input = taskInput(raw, report.seq);
    if (input && blocked(["task", input.source.id, input.source.version, input.text])) return;
  }
  return {
    checks: rows.map(c => ({ name: c.name, passed: !!c.passed, final: verified.some(item => item.checkId === c.id) })),
    reports, summary: task.summary, identity: [task.merged, task.deliveryRevision, verified.map(c => c.checkId)],
  };
}

function workspaceReports(db: Database.Database, task: Task) {
  const checks = db.prepare<[string, number], Pick<Check, "name" | "kind" | "success" | "sha" | "verificationId"> & { summary: string | null }>(`
    SELECT json_extract(body,'$.name') name,json_extract(body,'$.kind') kind,json_extract(body,'$.success') success,
      json_extract(body,'$.sha') sha,json_extract(body,'$.verificationId') verificationId,json_extract(body,'$.delivery.summary') summary
    FROM records WHERE kind='check' AND owner=? AND json_extract(body,'$.taskId')=owner
      AND json_extract(body,'$.revision')=? ORDER BY rowid DESC LIMIT 40`).all(task.id, task.revision).reverse();
  const reports = db.prepare<[string], { result: string; failed: number }>(`
    SELECT json_extract(body,'$.evidence') result, json_extract(body,'$.status')<>'completed' failed
    FROM records WHERE kind='workerResult' AND owner=? AND json_type(body,'$.evidence')='text'
    ORDER BY rowid DESC LIMIT 8`).all([task.id, task.goalVersion ?? 1, task.revision].join("/")).reverse();
  const same = checks.filter(c => task.verificationId && c.verificationId === task.verificationId && c.sha === task.candidateSha);
  const report = same.findLast(c => c.kind === "review");
  const final = task.deliveryPolicy && task.mergeSha && task.mergeSha === task.candidateSha &&
    task.status === "delivered" && report?.success && report.name === "TaskLead 正式复验报告";
  return {
    checks: checks.filter(c => c.kind !== "review").map(c => ({
      name: c.name, passed: !!c.success, final: !!final && c.success && same.findLast(item => item.kind === c.kind) === c,
    })),
    reports, summary: checks.findLast(c => c.kind === "review" && c.sha === task.candidateSha && c.success && c.summary)?.summary,
    identity: [task.mergeSha, task.revision, task.verificationId, task.candidateSha],
  };
}

function taskEvidence(sources: WorkSources, ref: TaskRef): WorkEvidence | undefined {
  const task = readWorkTask(sources, ref.scope, ref.taskId);
  if (!task || task.goalRevision !== ref.goalRevision || !["completed", "delivered", "failed"].includes(task.status) ||
      prohibited(task.title + "\n" + task.goal)) return;
  const evidence = task.workspace
    ? workspaceReports(sources.workspace!.db, task.workspace) : engineReports(sources.engine!, ref, task, sources.knowledge);
  if (!evidence) return;
  const { checks, reports, summary, identity } = evidence;
  const title = publicReport(reviewGoal(task.title));
  if (!title) return;
  const facts: WorkReport[] = [{ title: "原目标", content: compact(publicReport(reviewGoal(task.goal)) || title, 1000) }];
  for (const report of reports) {
    const content = publicReport(report.result);
    if (content) facts.push({ title: report.failed ? "受阻时的报告" : "处理记录（执行者自述）", content });
  }
  const result = publicReport(summary);
  if (result) facts.push({ title: "交付说明（执行者自述）", content: result });
  const safe = checks.filter(c => c.name && publicReport(c.name) === c.name.trim());
  const failures = [...new Set(safe.filter(c => !c.passed).map(c => compact(c.name, 120)))].slice(0, 6);
  if (failures.length) facts.push({ title: "曾失败的检查", content: failures.join("、") });
  const final = safe.filter(c => c.final).map(c => compact(c.name, 120));
  if (facts.length === 1) {
    if (!safe.length) return;
    facts.push({ title: "检查记录", content: safe.slice(-6).map(c => compact(c.name, 120) + (c.passed ? "通过" : "失败")).join("、") });
  }
  const verification = task.status === "failed" ? "任务失败，解决方法仍需验证。"
    : final.length ? "合入后复验通过的检查有 " + final.join("、") + "。复用时仍需检查当前版本。"
    : "未找到与本次交付绑定的合入后复验记录，效果待核对。";
  return {
    title: compact(title, 160), facts, verification,
    outcome: task.status === "failed" ? "failure" : final.length ? "success" : "unknown",
    version: digest(JSON.stringify([ref, task.sessionId, task.title, task.status, task.goal, identity, facts, verification])),
    sessionId: task.sessionId ?? undefined,
  };
}

function editEvidence(sources: WorkSources, turn: string): WorkEvidence | undefined {
  const workspace = turn.startsWith("workspace:");
  const db = workspace ? sources.workspace?.db : sources.engine;
  if (!db?.open || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_edit_runs'").get()) return;
  const user = userTurn(sources.engine, turn, sources.message);
  if (!user || prohibited(user.content)) return;
  const [, input, reply] = turn.split(":");
  const edit = db.prepare<[string, string], { id: string; status: string; files: number; checks: string }>(`
    SELECT r.id,r.status,r.checks,(SELECT count(*) FROM session_file_changes f
      WHERE f.root=r.root AND f.session=r.session AND f.run=r.id AND f.undone=0) files
    FROM session_edit_runs r WHERE r.session=? AND r.messageId=? AND r.endedAt IS NOT NULL
      AND r.status IN ('completed','failed') ORDER BY r.rowid DESC LIMIT 1`)
    .get(user.sessionId, workspace ? input : turn);
  if (!edit?.files) return;
  const answer = workspace
    ? db.prepare("SELECT json_extract(body,'$.text') FROM records WHERE kind='chat' AND id=? AND owner=?").pluck().get(reply, user.sessionId)
    : db.prepare(`SELECT content FROM messages WHERE sessionId=? AND anchorUserMessageId=? AND role='assistant'
        AND taskId IS NULL AND (json_extract(replyActivity,'$.status')='completed' OR replyActivity IS NULL)
        ORDER BY rowid DESC LIMIT 1`).pluck().get(user.sessionId, turn);
  const report = typeof answer === "string" && publicReport(answer);
  if (!report) return;
  const goal = publicReport(reviewGoal(user.content));
  const title = compact(goal || report, 100);
  const facts: WorkReport[] = [
    { title: "修改目标", content: compact(goal || title, 600) },
    { title: "处理记录（执行者自述）", content: report },
  ];
  const checks: EditRun["checks"] = JSON.parse(edit.checks);
  const passed = checks.filter(c => c.success).length;
  const verification = (edit.status === "failed" ? "本轮未完成。" : "") +
    "本轮修改 " + edit.files + " 个文件，命令成功 " + passed + " 次、失败 " + (checks.length - passed) + " 次。未认定为正式验收。";
  return {
    title, facts, verification, sessionId: user.sessionId, outcome: edit.status === "failed" ? "failure" : "unknown",
    version: digest(JSON.stringify([turn, user.content, edit.id, edit.status, facts, verification])),
  };
}

export function workEvidence(sources: WorkSources, ref: WorkRef) {
  return "turn" in ref ? editEvidence(sources, ref.turn) : taskEvidence(sources, ref);
}
