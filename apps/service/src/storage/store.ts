import { LocalCommands } from "../local-commands.js";
import { attachmentContext, type PreparedAttachment } from "../domain/attachments.js";
import type { TrashedTask, WorkerAssignment, Attachment, QueuedMessage, BoardTask, ChatSession, MainDetail, MainMessage, RoleOverride, SessionPreferences } from "@agent-devdesk/contracts";
import { resolveRoles, roleDifferences } from "../domain/roles.js";
import { migrateActors } from "./role-migration.js";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ExternalSkills } from "../resources/external-skills.js";
import { UsageStore } from "./usage.js";
import { ModelPrices, type PriceCatalog } from "../agent/model-prices.js";
import { activeStates, AppError, defaultRoles, now } from "../domain/domain.js";
import { planBlockers } from "../domain/plan-blockers.js";
import type { Check, Message, ModelSettings, Project, Proposal, Role, RoleId, RoleRun, Skill, Task, TaskEvent, TaskQuestion } from "../domain/domain.js";

type MainState = Pick<MainDetail, "scope" | "proposal" | "error">;
type Collection = "trashedTask" | "workerResult" | "queued" | "session" | "chat" | "discussion" | "project" | "removedProject" | "task" | "run" | "check" | "message" | "proposal" | "question" | "skill" | "settings";
type Connection = ModelSettings & { id: string; name: string };
type Entry = { body: string };
type EventEntry = Entry & { seq: number };

export class Store {
  readonly localCommands: LocalCommands;
  workspaceMemory?: (projectId: string | null) => import("../engine/memory.js").MemoryService | undefined;
  wakeWorkspaceLearning?: (projectId: string) => void;
  readonly db;
  readonly usage: UsageStore;
  readonly externalSkills: ExternalSkills;
  readonly prices: ModelPrices;
  emit: (event: TaskEvent) => void = () => {};

  constructor(filename: string) {
    this.db = new Database(filename);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec([
      "CREATE TABLE IF NOT EXISTS attachments (id TEXT PRIMARY KEY, bytes BLOB NOT NULL, text TEXT NOT NULL);",
      "CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, owner TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (kind,id));",
      "CREATE INDEX IF NOT EXISTS records_owner ON records(kind,owner);",
      "CREATE TABLE IF NOT EXISTS task_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, body TEXT NOT NULL);",
      "CREATE INDEX IF NOT EXISTS events_task ON task_events(task_id,seq);",
    ].join("\n"));
    this.externalSkills = new ExternalSkills(this.db);
    this.usage = new UsageStore(this.db);
    this.localCommands = new LocalCommands(this.db);
    this.prices = new ModelPrices(
      this.get<PriceCatalog>("settings", "models.dev-v1"),
      catalog => this.put("settings", "models.dev-v1", "", catalog),
    );
    this.migrateProjectRoles();
    this.db.transaction(() => {
      for (const project of this.projects()) this.ensureMain(project.id);
      const linked = new Set(this.sessions().map(session => session.taskId));
      for (const task of this.tasks()) if (!linked.has(task.id)) this.createSession(task.projectId, task);
    })();
  }

  private put<T>(kind: Collection, id: string, owner: string, value: T) {
    this.db.prepare("INSERT INTO records VALUES (?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET owner=excluded.owner,body=excluded.body")
      .run(kind, id, owner, JSON.stringify(value));
    return value;
  }

  private get<T>(kind: Collection, id: string): T | undefined {
    const row = this.db.prepare("SELECT body FROM records WHERE kind=? AND id=?").get(kind, id) as Entry | undefined;
    return row ? JSON.parse(row.body) as T : undefined;
  }

  private list<T>(kind: Collection, owner?: string): T[] {
    const rows = owner === undefined
      ? this.db.prepare("SELECT body FROM records WHERE kind=? ORDER BY rowid").all(kind)
      : this.db.prepare("SELECT body FROM records WHERE kind=? AND owner=? ORDER BY rowid").all(kind, owner);
    return (rows as Entry[]).map(row => JSON.parse(row.body) as T);
  }

  get hasUpdateActivity() {
    // A queued chat left on disk after an error requires explicit resumption;
    // automatic hand-off keeps its discussion job until the next one is installed.
    if (this.localCommands.hasActivity) return true;
    for (const task of this.tasks()) {
      if (activeStates.has(task.status)) return true;
      if (!["draft", "review", "ready", "delivered", "failed", "interrupted"].includes(task.status))
        throw new Error("无法确认任务状态");
    }
    const run = this.db.prepare(`SELECT json_extract(body,'$.status') FROM records WHERE kind='run'
      AND coalesce(json_extract(body,'$.status'),'') NOT IN ('completed','blocked','failed','interrupted') LIMIT 1`).pluck().get();
    if (run !== undefined && run !== "running") throw new Error("无法确认 Agent 状态");
    return run === "running";
  }

  async importModelUsage(data: string, signal: AbortSignal) {
    if (this.get<boolean>("settings", "usage_history_imported")) return;
    await this.usage.restoreFromSessions(join(data, "sessions"), signal);
    signal.throwIfAborted();
    this.put("settings", "usage_history_imported", "", true);
  }

  private projectRecords<T>(kind: "session" | "task" | "trashedTask", projectId?: string) {
    if (projectId !== undefined) {
      this.project(projectId);
      return this.list<T>(kind, projectId);
    }
    const rows = this.db.prepare(`SELECT body FROM records WHERE kind=?
      AND ((kind='session' AND owner='') OR owner IN (SELECT id FROM records WHERE kind='project')) ORDER BY rowid`).all(kind) as Entry[];
    return rows.map(row => JSON.parse(row.body) as T);
  }
  sessions(projectId?: string) { return this.projectRecords<ChatSession>("session", projectId); }
  recentSessions(sessions: ChatSession[]) {
    // Both histories append messages in order. Use the owner index to skip system notices
    // without loading entire transcripts into each workspace snapshot.
    const last = this.db.prepare(`SELECT json_extract(body, '$.createdAt') FROM records
      WHERE kind=@kind AND owner=@owner AND json_extract(body, '$.role') != 'system'
      AND EXISTS (SELECT 1 FROM records WHERE kind=@kind AND owner=@owner AND json_extract(body, '$.role')='user')
      ORDER BY rowid DESC LIMIT 1`).pluck();
    return sessions.flatMap(session => {
      if (session.archived) return [];
      const lastMessageAt = last.get(session.target === "task"
        ? { kind: "message", owner: session.taskId } : { kind: "chat", owner: session.id }) as string | undefined;
      return lastMessageAt ? [{ id: session.id, lastMessageAt }] : [];
    });
  }
  emptySessionIds() {
    const rows = this.db.prepare(`SELECT s.id FROM records s
      WHERE s.kind = 'session' AND json_extract(s.body, '$.target') = 'main'
      AND (s.owner='' OR s.owner IN (SELECT id FROM records WHERE kind='project'))
      AND NOT EXISTS (SELECT 1 FROM records m WHERE m.kind = 'chat' AND m.owner = s.id)`).all() as { id: string }[];
    return rows.map(row => row.id);
  }
  session(id: string) {
    const session = this.get<ChatSession>("session", id);
    if (!session) throw new AppError(404, "SESSION_MISSING", "会话不存在");
    if (session.projectId !== null) this.project(session.projectId);
    return session;
  }
  private saveSession(session: ChatSession) {
    // records.owner is NOT NULL. The empty owner is reserved for ungrouped conversations.
    return this.put("session", session.id, session.projectId ?? "", session);
  }
  setReplyTitle(id: string, name: string) {
    const session = this.session(id);
    if (session.projectId !== null || session.nameIsManual || session.name === name) return;
    this.saveSession({ ...session, name, nameVersion: (session.nameVersion ?? 0) + 1 });
  }
  createSession(projectId: string | null, task?: Task) {
    if (projectId !== null) this.project(projectId);
    if (task && task.projectId !== projectId) throw new AppError(409, "PROJECT_MISMATCH", "任务与会话所属项目不一致");
    const time = now();
    const session: ChatSession = {
      id: randomUUID(), name: task?.title ?? "新会话",
      createdAt: task?.createdAt ?? time, updatedAt: task?.updatedAt ?? time,
      ...(task ? { target: "task" as const, projectId: task.projectId, taskId: task.id } : { target: "main" as const, projectId, taskId: null }),
    };
    return this.saveSession(session);
  }
  setSessionArchived(id: string, archived: boolean) {
    return this.saveSession({ ...this.session(id), archived });
  }
  renameSession(id: string, input: string, nameVersion: number) {
    const name = input.trim();
    if (!name || Array.from(name).length > 100 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) {
      throw new AppError(400, "INVALID_SESSION_NAME", "请输入 1 至 100 个字符的单行会话名称");
    }
    return this.db.transaction(() => {
      const session = this.session(id);
      if ((session.nameVersion ?? 0) !== nameVersion) {
        throw new AppError(409, "SESSION_NAME_CONFLICT", "会话名称已更新，请关闭后重新编辑");
      }
      return this.saveSession({
        ...session, name, nameVersion: nameVersion + 1, nameIsManual: true, updatedAt: now(),
      });
    }).immediate();
  }
  ensureMain(projectId: string) {
    return this.sessions(projectId).find(session => session.target === "main") ?? this.createSession(projectId);
  }
  setSessionPreferences(id: string, preferences: SessionPreferences) {
    const session = this.session(id);
    if (session.target !== "main") throw new AppError(409, "NOT_MAIN", "请在主会话中操作");
    if (preferences.connectionId) this.connection(preferences.connectionId);
    this.saveSession({ ...session, preferences });
  }
  queued(id: string) { return this.list<QueuedMessage>("queued", id); }
  enqueue(id: string, text: string, files: PreparedAttachment[], references?: QueuedMessage["references"]) {
    const queueId = randomUUID();
    this.db.transaction(() => {
      this.put("queued", queueId, id, { id: queueId, text, references, attachments: this.saveAttachments(files) });
    })();
  }
  dequeue(id: string, queueId: string, discard = false) {
    const item = this.queued(id).find(entry => entry.id === queueId);
    if (!item) throw new AppError(409, "QUEUE_CHANGED", "这条消息已处理，请刷新会话");
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM records WHERE kind='queued' AND id=? AND owner=?").run(queueId, id);
      if (discard) for (const file of item.attachments ?? []) this.db.prepare("DELETE FROM attachments WHERE id=?").run(file.id);
    })();
    return item;
  }
  mainDetail(id: string): MainDetail {
    const session = this.session(id);
    if (session.target !== "main") throw new AppError(409, "NOT_MAIN", "请在主会话中操作");
    return { session, queued: this.queued(id), messages: this.list<MainMessage>("chat", id), ...this.get<MainState>("discussion", id) };
  }
  setDiscussion(id: string, state: MainState) { this.put("discussion", id, id, state); }
  saveAttachments(files: PreparedAttachment[]) {
    if (!files.length) return undefined;
    const insert = this.db.prepare("INSERT INTO attachments (id, bytes, text) VALUES (?, ?, ?)");
    return files.map(({ info, bytes, text }) => {
      insert.run(info.id, bytes, text);
      return info;
    });
  }
  attachment(id: string) {
    const row = this.db.prepare("SELECT bytes, text FROM attachments WHERE id=?").get(id) as { bytes: Buffer; text: string } | undefined;
    if (!row) throw new AppError(404, "ATTACHMENT_MISSING", "找不到该附件");
    return row;
  }
  attachmentContext(messages: { attachments?: Attachment[] }[]) {
    return attachmentContext(messages.flatMap(item => item.attachments ?? []), id => this.attachment(id));
  }
  chat(id: string, role: MainMessage["role"], text: string, taskId?: string, activity?: MainMessage["activity"], attachments?: Attachment[]) {
    const session = this.session(id);
    const stamp = now();
    const first = !session.nameIsManual && role === "user" && !this.db.prepare("SELECT 1 FROM records WHERE kind='chat' AND owner=? LIMIT 1").get(id);
    const name = first ? Array.from((text || attachments?.[0]?.name || session.name).replace(/\s+/g, " ")).slice(0, 28).join("") : session.name;
    this.saveSession({
      ...session, name, updatedAt: stamp,
      ...(name !== session.name && { nameVersion: (session.nameVersion ?? 0) + 1 }),
    });
    const message: MainMessage = { id: randomUUID(), sessionId: id, role, text, createdAt: stamp, taskId, activity, attachments };
    return this.put("chat", message.id, id, message);
  }

  projects() { return this.list<Project>("project"); }
  // Only the registration changes. Sessions, tasks and settings keep their project ID.
  removeProject(id: string) {
    this.project(id);
    this.db.prepare("UPDATE records SET kind='removedProject' WHERE kind='project' AND id=?").run(id);
  }
  reopenProject(path: string) {
    const current = this.projects().find(item => item.path === path);
    if (current) return current;
    const project = this.list<Project>("removedProject").find(item => item.path === path);
    if (project) this.db.prepare("UPDATE records SET kind='project' WHERE kind='removedProject' AND id=?").run(project.id);
    return project;
  }
  tasks(projectId?: string) { return this.projectRecords<Task>("task", projectId); }
  trashedTasks(projectId?: string) { return this.projectRecords<TrashedTask>("trashedTask", projectId); }
  planBlockers(task: Task) {
    if (task.status !== "review" || !task.plan?.waiting) return;
    return planBlockers(this.tasks(task.projectId), this.awaitingAnswerTaskIds()).get(task.id);
  }
  boardTasks(awaiting = this.awaitingAnswerTaskIds()): BoardTask[] {
    const latest = this.db.prepare(`SELECT json_extract(body, '$.text') AS text FROM task_events
      WHERE task_id=? AND json_extract(body, '$.kind') IN ('agent.retry_scheduled','agent.tool_started','agent.message_completed','task.status_changed','check.completed','question.pending','agent.started')
      ORDER BY seq DESC LIMIT 1`);
    const tasks = this.tasks();
    const blockers = planBlockers(tasks, awaiting);
    return tasks.map(task => {
      const runs = this.runs(task.id);
      const agents = [...new Map(runs.map(run => [run.workerId || run.questionOnly ? run.id : run.role, {
        runId: run.id, role: run.role, name: run.workerId ?? run.actor ?? run.config.name, running: run.status === "running", startedAt: run.startedAt,
      }])).values()];
      const checks = this.checks(task.id).filter(check => task.verificationId && check.verificationId === task.verificationId
        && check.sha === task.candidateSha && check.revision === task.revision);
      const results = [...new Map(checks.map(check => [check.kind, check.success])).values()];
      const assignments = this.workerResults(task);
      const workers = { total: assignments.length, completed: 0, failed: 0, blocked: 0, running: 0, cancelled: 0 };
      for (const worker of assignments) if (worker.status !== "queued") workers[worker.status]++;
      const event = latest.get(task.id) as { text: string } | undefined;
      return { ...task, goalHistory: undefined, planBlockers: blockers.get(task.id),
        activity: { agents, workers: workers.total ? workers : undefined, latest: (task.error || event?.text)?.slice(0, 200),
        passed: results.filter(Boolean).length, failed: results.includes(false) } };
    });
  }
  skills() { return this.list<Skill>("skill"); }
  proposalHistory(id: string) { return this.list<Proposal>("proposal", id); }
  private workerScope(task: Task) {
    return [task.id, task.goalVersion ?? 1, task.revision].join("/");
  }
  workerResults(task: Task) {
    return this.list<WorkerAssignment>("workerResult", this.workerScope(task));
  }
  completedWorkers(task: Task) {
    return this.workerResults(task).filter(worker => worker.status === "completed");
  }
  runs(id: string) { return this.list<RoleRun>("run", id); }
  question(id: string) { return this.list<TaskQuestion>("question", id).find(item => item.status === "pending"); }
  saveQuestion(question: TaskQuestion) {
    const task = this.task(question.taskId);
    if (question.status === "pending" && task.originMainSessionId) {
      this.chat(task.originMainSessionId, "system", task.title + " · 需要答复\n" + question.text, task.id);
    }
    return this.put("question", question.id, question.taskId, question);
  }
  checks(id: string) { return this.list<Check>("check", id); }
  messages(id: string) { return this.list<Message>("message", id); }
  project(id: string) {
    const project = this.get<Project>("project", id);
    if (!project) throw new AppError(404, "PROJECT_MISSING", "找不到项目");
    return project;
  }
  task(id: string) {
    const task = this.get<Task>("task", id);
    if (!task) throw new AppError(404, "TASK_MISSING", "找不到任务");
    this.project(task.projectId);
    return task;
  }
  saveProject(project: Project) {
    return this.db.transaction(() => {
      this.put("project", project.id, "", project);
      this.ensureMain(project.id);
      return project;
    })();
  }
  saveTask(task: Task) { return this.put("task", task.id, task.projectId, task); }
  saveRun(run: RoleRun) { return this.put("run", run.id, run.taskId, run); }
  saveCheck(check: Check) { return this.put("check", check.id, check.taskId, check); }
  saveSkill(skill: Skill) { return this.put("skill", skill.id, "", skill); }
  saveProposal(taskId: string, proposal: Proposal) { return this.put("proposal", taskId + "/" + proposal.revision, taskId, proposal); }
  proposal(taskId: string, revision: number) { return this.get<Proposal>("proposal", taskId + "/" + revision); }
  requestLogsEnabled() { return this.get<boolean>("settings", "request-logs-enabled") === true; }
  setRequestLogsEnabled(enabled: boolean) { this.put("settings", "request-logs-enabled", "", enabled); }
  setModel(model: ModelSettings) { return this.put("settings", "model", "", model); }
  model(): ModelSettings {
    return this.get<ModelSettings>("settings", "model") ?? { protocol: "openai-completions", baseUrl: "", modelId: "", apiKey: "" };
  }
  defaultConnectionId() { return this.get<string | null>("settings", "default-connection") ?? null; }
  setDefaultConnection(id: string | null) {
    if (id) this.connection(id);
    return this.put("settings", "default-connection", "", id);
  }
  effectiveModel() {
    const id = this.defaultConnectionId();
    return id ? this.connection(id) : this.model();
  }
  awaitingAnswerTaskIds() {
    const rows = this.db.prepare(`SELECT DISTINCT owner FROM records
      WHERE kind = 'question' AND json_extract(body, '$.status') = 'pending'
      AND owner IN (SELECT id FROM records WHERE kind='task' AND owner IN (SELECT id FROM records WHERE kind='project'))`).all() as { owner: string }[];
    return rows.map(row => row.owner);
  }
  publicModel() { const { apiKey, ...model } = this.model(); return { ...model, hasKey: Boolean(apiKey) }; }

  connections() { return this.list<Connection>("settings", "connections"); }
  connection(id: string) {
    const connection = this.connections().find(item => item.id === id);
    if (!connection) throw new AppError(404, "MODEL_CONNECTION_MISSING", "找不到角色配置的模型连接");
    return connection;
  }
  saveConnection(value: Connection) { return this.put("settings", "model:" + value.id, "connections", value); }
  publicConnections() {
    return this.connections().map(({ apiKey, ...connection }) => ({ ...connection, hasKey: Boolean(apiKey) }));
  }

  private migrateProjectRoles() {
    // Legacy records contain entire forms. Compare against the pre-edit defaults
    // once, before a later change to global settings can turn them into overrides.
    this.db.transaction(() => {
      const legacy = (roles: { id: string }[]) => roles.some(role => ["planner", "builder", "verifier"].includes(role.id));
      const defaults = this.get<Role[]>("settings", "roles");
      if (defaults && legacy(defaults)) {
        this.put("settings", "legacy-roles", "", defaults);
        const version = randomUUID();
        this.put("settings", "roles", "", resolveRoles(defaultRoles, migrateActors(defaults), version).roles);
      }
      const global = this.roles();
      for (const project of this.projects()) {
        const key = "roles:" + project.id;
        const saved = this.get<Role[] | { overrides: RoleOverride[] }>("settings", key);
        if (saved && legacy(Array.isArray(saved) ? saved : saved.overrides)) {
          this.put("settings", "legacy-" + key, "", saved);
          const overrides = Array.isArray(saved)
            ? roleDifferences(global, resolveRoles(global, migrateActors(saved), "legacy").roles)
            : migrateActors(saved.overrides);
          this.put("settings", key, "", { overrides, version: randomUUID() });
        } else if (Array.isArray(saved)) {
          this.put("settings", key, "", { overrides: roleDifferences(global, saved), version: randomUUID() });
        }
      }
    })();
  }

  roles(projectId?: string): Role[] {
    if (projectId) return this.projectRoles(projectId).roles;
    const global = this.get<Role[]>("settings", "roles") ?? defaultRoles;
    return global.map(role => ({ ...role, version: role.version ?? "initial" }));
  }
  projectRoles(projectId: string) {
    this.project(projectId);
    return this.savedProjectRoles(projectId);
  }
  rolesUsingSkills() {
    const projects = [...this.projects(), ...this.list<Project>("removedProject")];
    return [...this.roles(), ...projects.flatMap(project => this.savedProjectRoles(project.id).roles)];
  }
  private savedProjectRoles(projectId: string) {
    const global = this.roles();
    const saved = this.get<{ overrides: RoleOverride[]; version: string }>("settings", "roles:" + projectId);
    const version = global[0].version + "/" + projectId + "/" + (saved?.version ?? "initial");
    return resolveRoles(global, saved?.overrides ?? [], version);
  }
  private checkRoleVersion(current: string, versions: (string | undefined)[]) {
    if (versions.some(version => version !== undefined && version !== current)) {
      throw new AppError(409, "ROLE_VERSION_CHANGED", "角色设置已更新，请刷新后核对最新配置再保存");
    }
  }
  resolveSkills(ids: string[], projectId?: string | null, remember = false, previous: string[] = []) {
    const library = new Map(this.skills().map(skill => [skill.id, skill]));
    const project = projectId ? this.project(projectId) : undefined;
    const names = new Set<string>();
    const result: Skill[] = [];
    const resolveExternal = ids.some(id => id.startsWith("external-")) ? this.externalSkills.resolver(project, remember) : undefined;
    for (const id of new Set(ids)) {
      const external = id.startsWith("external-");
      const skill = external ? resolveExternal?.(id) : library.get(id);
      const name = skill?.name ?? (external ? this.externalSkills.remembered(id, projectId)?.name : undefined);
      if (name && names.has(name)) throw new AppError(400, "SKILL_CONFLICT", "同一角色只能启用一份同名技能：" + name);
      if (name) names.add(name);
      if (!skill) {
        // Keep stale assignments removable without blocking unrelated work or falling back by name.
        if (external && (!remember || previous.includes(id))) continue;
        throw new AppError(400, "SKILL_MISSING", "所选技能尚未加载或已失效，请刷新后重新选择");
      }
      result.push(skill);
    }
    return result;
  }
  private validateRoleResources(roles: RoleOverride[], projectId?: string) {
    const previous = this.roles(projectId);
    for (const role of roles) {
      if (role.connectionId) this.connection(role.connectionId);
      if (role.skillIds) this.resolveSkills(role.skillIds, projectId, true, previous.find(item => item.id === role.id)?.skillIds);
    }
  }
  setOverrides(projectId: string, overrides: RoleOverride[], version: string) {
    return this.db.transaction(() => {
      this.checkRoleVersion(this.projectRoles(projectId).version, [version]);
      this.validateRoleResources(overrides, projectId);
      this.put("settings", "roles:" + projectId, "", { overrides, version: randomUUID() });
      return this.projectRoles(projectId);
    })();
  }
  setRoles(value: Role[], projectId?: string, expected?: string) {
    return this.db.transaction(() => {
      const global = this.roles();
      const project = projectId ? this.projectRoles(projectId) : undefined;
      this.checkRoleVersion(project?.version ?? global[0].version!, [expected, ...value.map(item => item.version)]);
      if (project && projectId) {
        const overrides = roleDifferences(global, value, project.overrides);
        return this.setOverrides(projectId, overrides, project.version).roles;
      }
      this.validateRoleResources(value);
      const version = randomUUID();
      return this.put("settings", "roles", "", value.map(role => ({ ...role, version })));
    })();
  }

  message(taskId: string, role: string, text: string, runId?: string, attachments?: Attachment[], questionOnly?: boolean) {
    const message = { id: randomUUID(), taskId, role, runId, text, attachments, questionOnly, goalVersion: this.task(taskId).goalVersion ?? 1, createdAt: now() };
    return this.put("message", message.id, taskId, message);
  }

  insertEvent(taskId: string, kind: string, text: string, data?: unknown, role?: RoleId): TaskEvent {
    const body = { taskId, kind, text, data, role, createdAt: now() };
    const result = this.db.prepare("INSERT INTO task_events(task_id,body) VALUES (?,?)").run(taskId, JSON.stringify(body));
    return { ...body, seq: Number(result.lastInsertRowid) };
  }

  event(taskId: string, kind: string, text: string, data?: unknown, role?: RoleId): TaskEvent {
    const event = this.insertEvent(taskId, kind, text, data, role);
    this.emit(event);
    return event;
  }

  update(taskId: string, patch: Partial<Task>, event?: string) {
    const result = this.db.transaction(() => {
      const previous = this.task(taskId);
      if (("deliveryPolicy" in patch && (patch.deliveryPolicy?.approval !== previous.deliveryPolicy?.approval ||
          patch.deliveryPolicy?.evidenceRequired !== previous.deliveryPolicy?.evidenceRequired)) ||
          ("verification" in patch && patch.verification !== previous.verification && patch.goalVersion !== (previous.goalVersion ?? 1) + 1)) {
        throw new AppError(409, "DELIVERY_POLICY_LOCKED", "确认提案后不能修改合入策略和当前目标的验收类型");
      }
      const task = this.saveTask({ ...previous, ...patch, updatedAt: now() });
      if (patch.team) {
        const scope = this.workerScope(task);
        // A new assignment supersedes a successful namesake even if cancelled or interrupted.
        for (const worker of patch.team.workers) this.put("workerResult", scope + "/" + worker.id, scope, worker);
      }
      if (task.originMainSessionId && previous.status !== task.status) {
        const notice = task.plan && !task.plan.integration && task.status === "ready" ? "候选已通过，等待方案集成"
          : task.status === "delivered" && task.plan?.deliveredIn ? "已随方案交付 " + task.plan.deliveredIn.slice(0, 8)
          : task.status === "delivered" && task.workspaceMode === "shared" ? "当前工作区验收通过，未提交"
          : task.status === "delivered" ? "已合入 " + task.mergeSha?.slice(0, 8)
          : task.status === "ready" && task.deliveryPolicy?.approval !== "auto" ? "验收通过，等待合入"
          : task.status === "failed" ? "需要处理，" + task.error : undefined;
        if (notice) this.chat(task.originMainSessionId, "system", task.title + " · " + notice, task.id);
      }
      const logged = event ? this.insertEvent(task.id, "task.status_changed", event, { status: task.status }) : undefined;
      return { task, logged };
    })();
    if (result.logged) this.emit(result.logged);
    return result.task;
  }

  events(taskId?: string, after?: number): TaskEvent[] {
    const rows = taskId
      ? this.db.prepare("SELECT seq,body FROM (SELECT seq,body FROM task_events WHERE task_id=? ORDER BY seq DESC LIMIT 4000) ORDER BY seq").all(taskId)
      : this.db.prepare("SELECT seq,body FROM task_events WHERE seq > ? ORDER BY seq LIMIT 4000").all(after ?? 0);
    return (rows as EventEntry[]).map(row => ({ ...JSON.parse(row.body), seq: row.seq } as TaskEvent));
  }

  detail(id: string) {
    const task = this.task(id);
    return { task, planBlockers: this.planBlockers(task), workerResults: this.workerResults(task),
      runs: this.runs(id), events: this.events(id), messages: this.messages(id), proposal: task.planHash ? this.proposal(id, task.revision) : undefined, proposalHistory: this.proposalHistory(id), question: this.question(id), checks: this.checks(id) };
  }

  recover() {
    const tasks = this.tasks();
    for (const task of tasks) {
      const question = this.question(task.id);
      if (question) this.saveQuestion({ ...question, status: "cancelled" });
      for (const run of this.runs(task.id)) {
        if (run.status === "running") this.saveRun({ ...run, status: "interrupted", endedAt: now() });
      }
      if (task.plan && task.status === "review" && task.plan.dependsOn.every(key =>
          tasks.some(item => item.plan?.id === task.plan!.id && item.plan?.key === key &&
            item.status === (task.workspaceMode === "shared" ? "delivered" : "ready")))) {
        this.update(task.id, { status: "interrupted", resumeAt: "implement", plan: { ...task.plan, waiting: false } },
          "方案已确认，服务重启后可继续实施");
      }
      if (!activeStates.has(task.status)) continue;
      for (const worker of task.team?.workers ?? []) {
        if (worker.status === "running" || worker.status === "queued") worker.status = "cancelled";
      }
      this.update(task.id, { team: task.team, status: "interrupted", recoveryState: undefined, error: "上次运行在服务停止时中断" }, "运行已中断，核对工作区后可继续");
    }
  }
}
