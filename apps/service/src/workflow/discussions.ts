import { WorkspaceWrites } from "../workspace/shared-workspace.js";
import { discussionTimeout } from "./discussion-timeout.js";
import { publicMainTool } from "../activity-trace.js";
import { updateMainTrace } from "@agent-devdesk/contracts/engine/trace.js";
import type { ChatReference } from "@agent-devdesk/contracts/engine/contracts.js";
import { BrowserSessions, browserResumeMessage } from "../browser/sessions.js";
import { discussionFiles } from "./discussion-references.js";
import type { PreparedAttachment } from "../domain/attachments.js";
import { rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseScope, planContext } from "./task-plan.js";
import { prepareResources } from "../resources/resources.js";
import { prototypeContext } from "../previews/prototypes.js";
import type { MainLive, MainActivity, MainDetail, SessionPreferences, PlanItem, ScopeItem, SessionProposal, Task, TaskDraft, TaskScope } from "@agent-devdesk/contracts";
import { actorSession } from "../agent/actor-session.js";
import { ungroupedMemoryContext } from "../resources/memory-context.js";
import { workspaceKnowledgeTools } from "../resources/workspace-knowledge.js";
import { memoryTools } from "../resources/memory-tools.js";
import { mainPreviewTools } from "../previews/tools.js";
import { ProjectRuntimeManager } from "../agent/project-runtime.js";
import { resolveHarness } from "../agent/harness.js";
import type { runAgent } from "../agent/agent.js";
import { AppError, errorMessage, now } from "../domain/domain.js";
import type { Store } from "../storage/store.js";
import { git, openSpec } from "../workspace/commands.js";
import { SessionEditing } from "../workspace/session-edits.js";
import { explicitGraph } from "../workspace/check-graph.js";
import { workspaceWorkerTools } from "../engine/workspace-workers.js";
import { proposalFiles, readText, within } from "../workspace/files.js";
import { resolveRoleModel, resolveRoleRun } from "./role-run.js";
import { compactError } from "../agent/session-context.js";
import type { CompactionReceipt } from "@agent-devdesk/contracts/engine/session-context.js";
import { collectMainSessionStats } from "../agent/session-stats.js";
import { assertPlanningFiles, assertProposal, proposalHash, readProgress } from "./proposals.js";
import { targetHead } from "./delivery.js";
import { SharedProposals } from "./shared-proposal.js";

type Checks = Pick<Task, "testCommand" | "previewCommand" | "browserSteps">;
type Job = { kind: NonNullable<MainDetail["busy"]>; activity: MainActivity; controller: AbortController; done: Promise<void> };
const changed = () => new AppError(409, "DISCUSSION_CHANGED", "讨论内容已更新，请重新核对范围和提案");

function replyTitle(reply: string) {
  const lines = reply.slice(0, 2000).split(/^\s*(?:```|~~~)/m, 1)[0].split(/\r?\n/).map(line => line.trim());
  const heading = lines.find(line => /^#{1,6}\s+/.test(line));
  for (const line of [heading, ...lines]) {
    if (!line || line.startsWith("|")) continue;
    const title = line.replace(/^(?:#{1,6}|>|[-*+]|\d+\.)\s+/, "")
      .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1").replace(/\*\*|__|`/g, "")
      .replace(/^(?:好的|当然可以|没问题|可以)[，,！!。\s]+/, "")
      .split(/[。！？；]|[.!?](?:\s|$)/, 1)[0].replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").trim();
    if (!/[\p{L}\p{N}]/u.test(title) || /^(?:收到|好的|可以|没问题|当然可以|你好|您好)$/.test(title)) continue;
    return Array.from(title).slice(0, 28).join("");
  }
}

type LiveUpdate = Pick<MainLive, "delta" | "truncateTo" | "trace">;

function trackTools(activity: MainActivity, progress: (checking?: boolean) => void, output?: (update: LiveUpdate) => void): Parameters<typeof runAgent>[2] {
  let completed = 0;
  return (kind, text, data, trace) => {
    const check = (data as { tool?: string } | undefined)?.tool === "session_check";
    if (check && kind === "agent.tool_started") progress(true);
    else if (check && kind === "agent.tool_completed") progress(false);
    else progress();
    if (kind === "agent.message_completed") completed = activity.stream?.length ?? 0;
    if (kind === "agent.retry_scheduled") {
      activity.retry = text;
      if ((data as { discardDraft?: boolean })?.discardDraft) output?.({ delta: "", truncateTo: completed });
    } else if (kind === "agent.output_delta" || kind === "agent.message_completed" || kind === "agent.tool_started") {
      delete activity.retry;
    }
    // Only accept the projected SDK event, never the task log or raw arguments.
    if (trace) {
      const previous = activity.trace?.find(item => item.id === trace.id);
      const textOffset = previous ? previous.textOffset : activity.stream?.length;
      const positioned = textOffset ? { ...trace, textOffset } : trace;
      activity.trace = updateMainTrace(activity.trace, positioned);
      output?.({ trace: positioned });
    }
    if (kind === "agent.output_delta") output?.({ delta: text });
    if (kind !== "agent.tool_started" || !data || typeof data !== "object" || !("tool" in data)) return;
    if (typeof data.tool !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(data.tool)) return;
    activity.total = (activity.total ?? 0) + 1;
    activity.tools.push(publicMainTool(data.tool));
    if (activity.tools.length > 12) activity.tools.shift();
  };
}

// The agent returns only its last assistant message. Keep preceding public
// progress in display metadata, separate from the next prompt and learning.
function finishStream(activity: MainActivity) {
  const offset = activity.trace?.at(-1)?.textOffset;
  if (offset && activity.stream) activity.progressText = activity.stream.slice(0, offset);
  delete activity.stream;
  delete activity.retry;
}

export async function projectBase(store: Store, projectId: string, signal: AbortSignal) {
  const project = store.project(projectId);
  const root = await git(project.path, ["rev-parse", "--show-toplevel"], signal).catch(() => {
    signal.throwIfAborted();
    throw new AppError(409, "PROJECT_GIT_REQUIRED", "执行任务前，请在项目目录准备 Git 分支和初始提交");
  });
  if (realpathSync(root) !== project.path) throw new AppError(409, "PROJECT_ROOT", "执行任务时，项目目录须为 Git 仓库根目录");
  const branch = await git(project.path, ["symbolic-ref", "--short", "HEAD"], signal).catch(() => {
    signal.throwIfAborted();
    throw new AppError(409, "PROJECT_GIT_REQUIRED", "执行任务前，请先检出项目分支");
  });
  const sha = await git(project.path, ["rev-parse", "--verify", "HEAD"], signal).catch(() => {
    signal.throwIfAborted();
    throw new AppError(409, "PROJECT_COMMIT_REQUIRED", "执行任务前，请先为项目创建初始提交");
  });
  if (project.branch !== branch) store.saveProject({ ...project, branch });
  return { project, branch, sha };
}

export async function prepareSpec(cwd: string, signal: AbortSignal) {
  if (["config.yaml", "config.yml"].some(file => existsSync(join(cwd, "openspec", file)))) return;
  await openSpec(cwd, ["init", ".", "--tools", "none", "--no-animation", "--no-copilot-cloud"], signal);
  return readText(cwd, "openspec/config.yaml").version;
}

export function planPrompt(title: string, goal: string, folder: string, overview: string) {
  return [
    "为当前开发任务撰写 OpenSpec 提案，使用简体中文。", "标题：" + title, "目标：" + goal,
    "只可在指定提案目录中修改提案，不修改实现代码，任务使用 Markdown 未完成勾选框。",
    "根据项目已定义的 OpenSpec schema 创建必要工件，通常包括 proposal.md、design.md、specs/<capability>/spec.md 和 tasks.md。",
    "规格场景的结构关键字遵循 OpenSpec。场景覆盖验收，工作摘要在最后简述。",
    "工件目录：" + folder, "OpenSpec 状态：" + overview,
  ].join("\n");
}

const goalOf = (scope: ScopeItem) => [scope.goal, "\n验收条件", ...scope.criteria.map(item => "- " + item)].join("\n");

export class Discussions {
  readonly edits: SessionEditing;
  readonly browsers = new BrowserSessions();
  emit: (event: MainLive) => void = () => {};
  private jobs = new Map<string, Job>();
  capabilities?: import('../pi/service.js').PiCapabilities;
  compute?: import('../compute/service.js').ComputeService;
  private closing = false;
  constructor(private store: Store, private data: string, private agent: typeof runAgent,
    private start: (task: Task) => void, private redact: (value: string) => string, private runtimes = new ProjectRuntimeManager(),
    private readonly updates?: import("../update-gate.js").UpdateGate) {
    this.edits = new SessionEditing(store.db, [data], id => {
      const session = store.session(id);
      if (session.target !== "main" || !session.projectId) throw new AppError(403, "PROJECT_MAIN_REQUIRED", "仅项目主会话可直接修改文件");
      return { root: store.project(session.projectId).path, archived: session.archived, busy: this.jobs.has(id),
        project: "workspace:" + session.projectId, grants: store.roles(session.projectId).find(r => r.id === "main")?.tools };
    }, store.localCommands, updates);
  }

  busySessionIds() { return [...this.jobs.keys()]; }
  setPreferences(id: string, preferences: SessionPreferences) {
    this.idle(id);
    this.store.setSessionPreferences(id, preferences);
    return this.detail(id);
  }
  detail(id: string): MainDetail {
    const job = this.jobs.get(id);
    const detail = this.store.mainDetail(id);
    for (const message of detail.messages) {
      if (message.activity) message.activity.tools = message.activity.tools.map(publicMainTool);
    }
    const mainActor = this.store.roles(detail.session.projectId ?? undefined).find(role => role.id === "main");
    const modelId = mainActor?.modelId || (mainActor?.connectionId ? this.store.connection(mainActor.connectionId) : this.store.effectiveModel()).modelId;
    const result: MainDetail = { ...detail, defaults: { modelId, thinkingLevel: mainActor?.thinkingLevel }, busy: job?.kind, activity: job?.activity };
    result.browserHandoffId = this.browsers.handoff(id);
    result.stats = collectMainSessionStats(this.store, this.data, result, job?.activity);
    return result;
  }
  close() {
    this.closing = true;
    this.edits.close();
    const jobs = [...this.jobs.values()];
    for (const job of jobs) job.controller.abort();
    return Promise.allSettled([...jobs.map(job => job.done), this.browsers.shutdown()]);
  }
  cancel(id: string) {
    this.edits.stopChecks(id);
    this.jobs.get(id)?.controller.abort();
  }
  private idle(id: string) {
    this.updates?.assertOpen();
    if (this.closing || this.jobs.has(id)) throw new AppError(409, "DISCUSSION_BUSY", "当前会话正在处理请求");
    return this.store.mainDetail(id);
  }
  private launch(id: string, kind: Job["kind"], operation: (signal: AbortSignal, activity: MainActivity, progress: (checking?: boolean) => void) => Promise<void>) {
    const controller = new AbortController();
    const timeout = discussionTimeout();
    const signal = AbortSignal.any([controller.signal, timeout.signal]);
    const activity: MainActivity = { startedAt: now(), tools: [] };
    let finished = false;
    const done = Promise.resolve().then(() => operation(signal, activity, timeout.progress)).then(() => {
      finished = true;
    }).catch(error => {
      delete activity.retry;
      if (activity.stream || activity.trace?.length) {
        const partial = activity.stream ?? "";
        delete activity.stream;
        activity.interrupted = true;
        this.store.chat(id, "assistant", this.redact(partial), undefined, activity);
      }
      const { scope, proposal } = this.store.mainDetail(id);
      const message = controller.signal.aborted ? "已停止" : timeout.signal.aborted ? "会话连续 10 分钟没有进展，已停止" : this.redact(errorMessage(error)).slice(-4000);
      this.store.setDiscussion(id, { scope, proposal, error: message });
    }).finally(() => {
      timeout.close();
      if (kind === "chat") this.edits.finish(id, controller.signal.aborted ? "stopped" : finished ? "completed" : "failed");
      this.jobs.delete(id);
      this.emit({ sessionId: id, startedAt: activity.startedAt, done: true });
      // Stop or provider errors leave the queue on disk for an explicit retry.
      if (!finished || this.closing || signal.aborted || kind !== "chat") return;
      const next = this.store.queued(id)[0];
      if (!next) return;
      try { this.message(id, next.text, [], next.references, next.id); }
      catch (error) {
        const { scope, proposal } = this.store.mainDetail(id);
        this.store.setDiscussion(id, { scope, proposal, error: this.redact(errorMessage(error)) });
      }
    });
    this.jobs.set(id, { kind, activity, controller, done });
    return this.detail(id);
  }
  async compact(id: string, request: AbortSignal) {
    const { session, queued } = this.idle(id);
    if (session.target !== "main") throw changed();
    if (session.archived) throw compactError("archived");
    if (queued?.length) throw compactError("busy");
    const actor = actorSession(this.store, this.data, id, "main");
    if (!actor.resumeSessionFile) throw compactError("short");
    const project = session.projectId ? this.store.project(session.projectId) : null;
    const main = this.store.roles(project?.id).find(role => role.id === "main");
    const { model, thinkingLevel } = resolveRoleModel(this.store, main, session.preferences);
    const controller = new AbortController();
    const signal = AbortSignal.any([request, controller.signal, AbortSignal.timeout(600_000)]);
    const activity: MainActivity = { startedAt: now(), tools: [] };
    let receipt: CompactionReceipt | undefined;
    const done = Promise.resolve().then(async () => {
      await this.agent({
        ...actor, role: "main", model, thinkingLevel, prompt: "", instructions: "",
        compute: this.compute, projectId: project?.id,
        tools: [], skillPaths: [], extensionPaths: [], extraTools: [],
        cwd: project?.path ?? join(actor.sessionDir, "workspace"),
        runtime: project ? this.runtimes.get(project.id) : undefined,
        recordUsage: this.store.usage.record, prices: this.store.prices,
        manualCompaction: result => { receipt = result; },
      }, signal, () => {});
    });
    this.jobs.set(id, { kind: "compact", controller, activity, done });
    try {
      await done;
      if (!receipt) throw compactError("unloaded");
      return receipt;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(502, "COMPACT_FAILED", "无法压缩会话，请检查模型和会话记录");
    } finally {
      this.jobs.delete(id);
      this.emit({ sessionId: id, startedAt: activity.startedAt, done: true });
    }
  }
  private ungroupedActor(sessionId: string, text: string, preferences?: SessionPreferences) {
    const main = this.store.roles().find(role => role.id === "main");
    const { model, thinkingLevel, connectionId } = resolveRoleModel(this.store, main, preferences);
    return {
      compute: this.compute, role: "main" as const, model, thinkingLevel, connectionId, tools: [], skillPaths: [], extensionPaths: [],
      memory: ungroupedMemoryContext(this.store, sessionId, text),
      extraTools: workspaceKnowledgeTools(this.store, null, "main"),
      instructions: "这是未分组会话。根据对话和用户提供的附件回答，可按用户要求使用 browser 操作独立浏览器。当前没有关联项目，无法读取项目文件或执行任务。",
      recordUsage: this.store.usage.record, prices: this.store.prices,
    };
  }
  private mainActor(id: string, text: string, references?: ChatReference[]) {
    const session = this.store.session(id);
    if (session.projectId === null) throw changed();
    const { record, skills, model } = resolveRoleRun(this.store, { id, projectId: session.projectId, revision: 0 }, "main",
      session.target === "main" ? session.preferences : undefined);
    const resources = prepareResources(this.store, { projectId: session.projectId, target: "main", runId: record.id, sessionId: id, skills, text, references });
    return {
      compute: this.compute, projectId: session.projectId, connectionId: record.config.connectionId,
      model, role: record.role, instructions: [record.config.instructions, resources.instructions].filter(Boolean).join("\n"), tools: record.config.tools,
      onSkillRead: resources.onSkillRead, onResourcesUsed: resources.onResourcesUsed,
      sessionDir: join(this.data, "sessions", id, record.id), thinkingLevel: record.config.thinkingLevel,
      skillPaths: resources.skills.map(skill => skill.path), extensionPaths: resolveHarness(record.config),
      runtime: this.runtimes.get(session.projectId), memory: resources.memory,
      packageDir: join(this.data, "agent-packages", session.projectId),
      extraTools: [
        ...memoryTools(this.store, session.projectId, "main", { runId: record.id, sessionId: id }),
        ...workspaceKnowledgeTools(this.store, session.projectId, "main"),
      ], recordUsage: this.store.usage.record, prices: this.store.prices,
    };
  }
  queue(id: string, text: string, files: PreparedAttachment[], references?: ChatReference[]) {
    if (this.jobs.get(id)?.kind !== "chat") throw changed();
    if (this.store.queued(id).length >= 5) throw new AppError(409, "QUEUE_FULL", "等待发送的消息已达 5 条");
    discussionFiles(this.store, id, text, references, true);
    this.store.enqueue(id, text, files, references);
    return this.detail(id);
  }
  queuedAction(id: string, queueId: string, action: "discard" | "resume") {
    if (action === "discard") {
      this.store.dequeue(id, queueId, true);
      return this.detail(id);
    }
    const next = this.idle(id).queued?.[0];
    if (next?.id !== queueId) throw changed();
    return this.message(id, next.text, [], next.references, queueId);
  }
  async resumeBrowser(id: string, handoffId: string) {
    const { session, queued } = this.idle(id);
    if (session.archived || session.target !== "main") throw changed();
    if (queued?.length) throw new AppError(409, "QUEUE_PENDING", "请先继续或移除待发消息");
    await this.browsers.resume(id, handoffId);
    return this.message(id, browserResumeMessage);
  }
  message(id: string, text: string, files: PreparedAttachment[] = [], references?: ChatReference[], queueId?: string) {
    const { session, scope: previous, messages } = this.idle(id);
    if (!queueId && this.store.queued(id).length) throw new AppError(409, "QUEUE_PENDING", "请先继续或移除待发消息");
    if (session.target !== "main") throw changed();
    const project = session.projectId === null ? null : this.store.project(session.projectId);
    const steps = !queueId && !files.length && !references?.length && explicitGraph(text);
    if (steps) {
      if (!project || session.archived || previous) throw changed();
      this.store.db.transaction(() => {
        const saved = this.store.chat(id, "user", text);
        this.edits.plans.accept(id, saved.id, { steps });
      })();
      return this.detail(id);
    }
    const fileContext = discussionFiles(this.store, id, text, references);
    const mainActor = project ? this.mainActor(id, text, references) : this.ungroupedActor(id, text, session.preferences);
    const learning = this.store.workspaceMemory?.(session.projectId)?.knowledge?.learning;
    const admit = learning?.admission();
    const actor = actorSession(this.store, this.data, id, "main");
    const history = actor.resumeSessionFile ? "" : messages.slice(-30).map(item => item.role + ": " + item.text).join("\n").slice(-48000);
    const message = this.store.db.transaction(() => {
      const attachments = queueId ? this.store.dequeue(id, queueId).attachments : this.store.saveAttachments(files);
      const saved = this.store.chat(id, "user", text, undefined, undefined, attachments);
      this.store.setDiscussion(id, {});
      return saved;
    })();
    return this.launch(id, "chat", async (signal, activity, progress) => {
      const context = this.store.attachmentContext(actor.resumeSessionFile ? [message] : [...messages.slice(-30), message]);
      const stream = trackTools(activity, progress, ({ delta, truncateTo, trace }) => {
        const offset = activity.stream?.length ?? 0;
        if (delta !== undefined) {
          delta = this.redact(delta);
          if (offset + delta.length > 120_000) return;
          activity.stream = (activity.stream ?? "").slice(0, truncateTo) + delta;
        }
        this.emit({ sessionId: id, startedAt: activity.startedAt, delta, offset, truncateTo, trace });
      });
      const input = { ...mainActor, ...actor, images: context.images, userPrompt: text,
        commands: { log: this.store.localCommands, owner: id }, onModelProgress: progress,
        pi: this.capabilities && { service: this.capabilities, scope: { sessionId: id, projectId: session.projectId },
          connectionId: mainActor.connectionId },
        extraTools: [...mainActor.extraTools, this.browsers.tool(id, signal, this.capabilities?.web,
          this.capabilities?.networkSignal(session.projectId ? "workspace/" + session.projectId : "ungrouped"))] };
      if (!project) {
        const cwd = join(actor.sessionDir, "workspace");
        mkdirSync(cwd, { recursive: true, mode: 0o700 });
        const prefix = history ? "历史对话\n" + history + "\n当前用户消息\n" : "";
        const output = await this.agent({ ...input, cwd, prompt: prefix + text + context.text, userPromptOffset: prefix.length }, signal, stream);
        signal.throwIfAborted();
        finishStream(activity);
        const reply = this.redact(output);
        const hasReply = messages.some(item => item.role === "assistant" && !item.activity?.interrupted);
        const title = hasReply || session.nameIsManual ? undefined : replyTitle(reply);
        const response = this.store.db.transaction(() => {
          const saved = this.store.chat(id, "assistant", reply, undefined, activity);
          if (title) this.store.setReplyTitle(id, title);
          return saved;
        })();
        admit?.(message.id, response.id);
        return;
      }
      const taskProgress = this.store.tasks(project.id).filter(task => task.originMainSessionId === id).slice(-9).map(task => ({
        title: task.title, status: task.status, plan: task.plan, version: task.goalVersion ?? 1, progress: task.progress,
        error: task.error?.slice(-500), candidate: task.candidateSha, merged: task.mergeSha,
        workers: this.store.workerResults(task).map(({ title, status, evidence }) => ({ title, status, evidence: evidence?.slice(-300) })),
      }));
      let scope: TaskScope | undefined;
      let preview: MainActivity["preview"];
      const editable = !session.archived && text !== browserResumeMessage;
      if (editable) this.edits.begin(id, message.id);
      const worker = this.store.roles(project.id).find(role => role.id === "worker");
      const delegation = editable && worker ? workspaceWorkerTools(this.edits, id, input.tools, worker.tools, job => {
        const { model, thinkingLevel } = resolveRoleModel(this.store, worker);
        return this.agent({
          role: "worker", workspaceWorker: true, cwd: job.root, model, thinkingLevel,
          sessionDir: join(this.data, "sessions", id, randomUUID()),
          instructions: job.instructions, prompt: job.prompt, tools: [], extraTools: job.tools,
          writePaths: [], workerShell: false, extensionPaths: [], skillPaths: [],
          compute: this.compute, projectId: project.id, onModelProgress: progress,
          recordUsage: this.store.usage.record, prices: this.store.prices,
        }, job.signal, () => {});
      }, signal) : [];
      const promptPrefix = ["本会话任务进度（只读，以最新状态为准）", JSON.stringify(taskProgress), prototypeContext(this.store, id), "历史对话", history, previous ? "上轮待审范围 " + JSON.stringify(previous) : "", editable ? this.edits.prompt(id) : "", "当前用户消息", ""].join("\n");
      const output = await this.agent({ ...input, cwd: project.path,
        extraTools: [...input.extraTools, ...mainPreviewTools(this.store, this.data, project.id, signal, () => this.edits.fullSignal(id)),
          ...(editable ? this.edits.tools(id, input.tools, signal) : []), ...delegation],
        requestProjectPreview: action => {
          if (scope || preview || this.edits.blocksPlanning(id)) throw new Error("一次只处理一份范围或项目操作");
          this.edits.finish(id, "completed");
          preview = { action, text: text.slice(0, 4000) };
        },
        prompt: promptPrefix + text + fileContext + context.text, userPromptOffset: promptPrefix.length,
        reviewScope: input => {
          if (preview) throw new Error("已有待确认的项目操作");
          if (this.edits.blocksPlanning(id)) throw new Error("请先说明本轮变更，等用户明确转为正式任务后再提交范围");
          scope = { ...parseScope(JSON.parse(this.redact(JSON.stringify(input)))), id: randomUUID() };
          this.edits.finish(id, "proposed");
        },
      }, signal, stream);
      signal.throwIfAborted();
      finishStream(activity);
      if (preview) activity.preview = preview;
      const response = this.store.db.transaction(() => {
        const saved = this.store.chat(id, "assistant", this.redact(output), undefined, activity);
        this.store.setDiscussion(id, { scope });
        return saved;
      })();
      // The learning queue must observe this turn's final checks and file state.
      this.edits.finish(id, "completed");
      admit?.(message.id, response.id);
    });
  }
  plan(id: string, scopeId: string, draftId?: string) {
    const { session, scope, proposal, messages } = this.idle(id);
    const { projectId } = session;
    if (!projectId || !scope || scope.id !== scopeId || proposal?.id !== draftId || proposal?.baseSha) throw changed();
    const mainActor = this.mainActor(id, goalOf(scope));
    const workspaceMode = this.edits.state(id).workspaceMode ?? "shared";
    const prototype = prototypeContext(this.store, id);
    this.store.setDiscussion(id, { scope, proposal });
    return this.launch(id, "plan", async (signal, activity, progress) => {
      const project = this.store.project(projectId);
      // Only the first draft can be unversioned. Replanning must produce a reviewable Git baseline.
      let base: Awaited<ReturnType<typeof projectBase>> | undefined;
      if (proposal || existsSync(join(project.path, ".git"))) {
        try { base = await projectBase(this.store, projectId, signal); }
        catch (error) {
          if (proposal || !(error instanceof AppError) ||
              !["PROJECT_GIT_REQUIRED", "PROJECT_ROOT", "PROJECT_COMMIT_REQUIRED"].includes(error.code)) throw error;
        }
      }
      if (!base && realpathSync(project.path) !== project.path) throw changed();
      const proposalId = randomUUID();
      const draft = join(this.data, "sessions", id, "draft-" + proposalId);
      mkdirSync(dirname(draft), { recursive: true, mode: 0o700 });
      const detached = base && workspaceMode === "isolated";
      if (base && detached) await git(project.path, ["worktree", "add", "--detach", draft, base.sha], signal);
      else mkdirSync(draft, { mode: 0o700 });
      let next: SessionProposal;
      try {
        const cwd = realpathSync(draft);
        if (base && !detached) {
          for (const config of ["openspec/config.yaml", "openspec/config.yml"]) {
            if (!existsSync(join(project.path, config))) continue;
            mkdirSync(join(cwd, "openspec"));
            writeFileSync(join(cwd, config), readText(project.path, config).content, { flag: "wx" });
            break;
          }
        }
        await prepareSpec(cwd, signal);
        const context = this.store.attachmentContext(messages.slice(-30));
        const generate = async (item?: PlanItem): Promise<TaskDraft> => {
          signal.throwIfAborted();
          const part = item ?? scope;
          const version = item ? randomUUID() : proposalId;
          const change = "task-" + version.slice(0, 12);
          await openSpec(cwd, ["new", "change", change, "--json"], signal);
          const overview = await openSpec(cwd, ["status", "--change", change, "--json"], signal);
          const folder = join(cwd, "openspec", "changes", change);
          const summary = await this.agent({ ...mainActor, cwd, proposalDir: folder, images: context.images, onModelProgress: progress,
            sessionDir: item ? join(mainActor.sessionDir, version) : mainActor.sessionDir,
            sourceProject: detached ? undefined : project.path,
            prompt: planPrompt(part.title, goalOf(part), folder, overview) + planContext(scope, item) + prototype + context.text +
              (detached ? "" : "\n这是仅供审阅的草稿。原项目只读，请用绝对路径查看原文：" + project.path),
          }, signal, trackTools(activity, progress));
          await openSpec(cwd, ["validate", change, "--type", "change", "--strict", "--no-interactive"], signal);
          await readProgress({ worktree: cwd, changeId: change }, signal);
          return { ...proposalFiles(folder, 1), workspaceMode, verification: part.verification ?? "web", id: version, prototypeContext: prototype || undefined,
            summary: this.redact(summary), baseSha: base?.sha, targetBranch: base?.branch };
        };
        const tasks = [];
        for (const item of scope.tasks ?? []) tasks.push({ ...await generate(item), key: item.key });
        next = await generate();
        if (tasks.length) next.tasks = tasks;
      } finally {
        if (detached) await git(project.path, ["worktree", "remove", "--force", draft]);
        else await rm(draft, { recursive: true, force: true });
      }
      signal.throwIfAborted();
      this.store.setDiscussion(id, { scope, proposal: next });
    });
  }
  reject(id: string, version: string) {
    const { proposal, scope } = this.idle(id);
    if (!scope || (proposal ?? scope).id !== version) throw changed();
    this.store.db.transaction(() => {
      this.store.setDiscussion(id, {});
      this.store.chat(id, "system", "已取消本次提案 · " + scope.title);
    })();
    return this.detail(id);
  }
  confirm(id: string, proposalId: string, checks: Checks, approval?: "auto" | "human") {
    const { scope, proposal, session } = this.idle(id);
    if (!scope || !proposal || proposal.id !== proposalId) throw changed();
    const workspaceMode = proposal.workspaceMode ?? "isolated";
    const shared = workspaceMode === "shared";
    const checkMode = () => {
      if (proposal.workspaceMode && (this.edits.state(id).workspaceMode ?? "shared") !== workspaceMode)
        throw new AppError(409, "WORKSPACE_MODE_CHANGED", "工作区模式已改变，请切回提案原模式或重新生成提案");
    };
    checkMode();
    if (shared && approval === "auto") throw new AppError(409, "SHARED_APPROVAL", "共享实施不支持自动合入");
    if (!proposal.targetBranch || !proposal.baseSha) {
      throw new AppError(409, "PROJECT_GIT_REQUIRED", "此草稿仅供审阅。执行任务需要在项目根目录准备 Git 分支和初始提交，再重新拟提案");
    }
    const checkPrototype = () => {
      if ((proposal.prototypeContext ?? "") !== prototypeContext(this.store, id)) {
        throw new AppError(409, "PROTOTYPE_CHANGED", "已采用的原型发生变化，请按当前版本重新生成提案");
      }
    };
    checkPrototype();
    const { projectId } = session;
    if (!projectId) throw changed();
    const project = this.store.project(projectId);
    const createdAt = now();
    const entries: { task: Task; draft: TaskDraft }[] = [];
    const addTask = (draft: TaskDraft, item?: PlanItem) => {
      if (draft.baseSha !== proposal.baseSha || draft.targetBranch !== proposal.targetBranch || draft.workspaceMode !== proposal.workspaceMode) throw changed();
      const part = item ?? scope;
      const dependsOn = item?.dependsOn ?? scope.tasks?.map(child => child.key) ?? [];
      const goal = goalOf(part) + (item?.independentOutcome ? "\n\n独立交付成果\n" + item.independentOutcome : "");
      const task: Task = {
        id: draft.id, projectId, workspaceMode, prototypeContext: proposal.prototypeContext, title: part.title, goal, originMainSessionId: id,
        createdAt, updatedAt: createdAt, status: "review", revision: draft.revision, ...(!item && checks),
        verification: draft.verification ?? "web",
        deliveryPolicy: { approval: item ? "human" : approval ?? "human", evidenceRequired: true },
        changeId: "task-" + draft.id.slice(0, 12), planHash: proposalHash(draft),
        targetBranch: draft.targetBranch, baseSha: draft.baseSha,
        plan: scope.tasks ? { id: proposalId, title: scope.title, key: item?.key ?? "integration",
          dependsOn, integration: !item, waiting: !!dependsOn.length } : undefined,
      };
      if (!item && task.verification === "non_application" && (checks.previewCommand || checks.browserSteps?.length)) {
        throw new AppError(400, "VERIFICATION_CHANGED", "提案按非应用验收，有页面需求请重新确认范围");
      }
      resolveRoleRun(this.store, task, "taskLead");
      entries.push({ task, draft });
    };
    if (scope.tasks?.length !== proposal.tasks?.length) throw changed();
    for (const item of scope.tasks ?? []) {
      const draft = proposal.tasks?.find(candidate => candidate.key === item.key);
      if (!draft) throw changed();
      addTask(draft, item);
    }
    addTask(proposal);
    this.store.setDiscussion(id, { scope, proposal });
    return this.launch(id, "confirm", async signal => {
      const checkBase = async () => {
        if (await targetHead(this.store, entries[0].task, signal) !== proposal.baseSha) {
          throw new AppError(409, "STALE_BASE", "项目提交已变化，请重新讨论并生成提案");
        }
      };
      await checkBase();
      const created: { path: string; ref: string }[] = [];
      const sharedFiles = new SharedProposals();
      const reservation = new WorkspaceWrites(project.path, this.store.db);
      if (shared) reservation.claimProject();
      try {
        for (const { task, draft } of entries) {
          if (shared) {
            task.worktree = project.path;
            await sharedFiles.install(task, draft, signal);
            continue;
          }
          const path = join(this.data, "worktrees", task.id);
          const ref = "agent-devdesk/" + task.id;
          mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
          signal.throwIfAborted();
          await git(project.path, ["worktree", "add", "-b", ref, path, task.baseSha!]);
          created.push({ path, ref });
          task.worktree = realpathSync(path);
          // On an uninitialized project the first candidate contributes the config.
          if (!task.plan?.waiting) task.initialConfigHash = await prepareSpec(task.worktree, signal);
          const folder = join(task.worktree, "openspec", "changes", task.changeId!);
          mkdirSync(folder, { recursive: true });
          if (realpathSync(folder) !== folder) throw new Error("提案目录不能包含符号链接");
          for (const file of draft.files) {
            const { target } = within(folder, file.path);
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, file.content, { flag: "wx" });
          }
          task.progress = await readProgress(task, signal);
          await assertPlanningFiles(task, signal);
          assertProposal(task, draft, folder, true);
        }
        await checkBase();
        signal.throwIfAborted();
        checkMode();
        this.store.db.transaction(() => {
          if (this.store.mainDetail(id).proposal?.id !== proposal.id) throw changed();
          checkPrototype();
          for (const { task, draft } of entries) {
            if (shared) assertProposal(task, draft, join(project.path, "openspec", "changes", task.changeId!), true);
            this.store.saveTask(task);
            this.store.saveProposal(task.id, { revision: draft.revision, files: draft.files, baseSha: task.baseSha,
              targetBranch: task.targetBranch, approvedAt: task.plan ? createdAt : undefined });
            this.store.createSession(projectId, task);
            this.store.chat(id, "system", (task.plan?.waiting ? "等待前置验收 · " : "已创建任务 · ") + task.title, task.id);
          }
          this.store.setDiscussion(id, {});
        })();
      } catch (error) {
        sharedFiles.rollback();
        for (const { path, ref } of created.reverse()) {
          await git(project.path, ["worktree", "remove", "--force", path]);
          await git(project.path, ["update-ref", "-d", "refs/heads/" + ref, proposal.baseSha!]);
        }
        throw error;
      } finally {
        reservation.release();
      }
      for (const { task } of entries) {
        this.store.event(task.id, "task.created", "已从主会话创建任务");
        if (task.plan?.waiting) continue;
        try { this.start(task); }
        catch (error) {
          const message = this.redact(errorMessage(error));
          this.store.update(task.id, task.plan
            ? { status: "failed", resumeAt: "implement", error: message }
            : { error: message }, message);
        }
      }
    });
  }
}
