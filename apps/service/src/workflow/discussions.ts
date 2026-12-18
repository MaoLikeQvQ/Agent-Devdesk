import type { ChatReference } from "@agent-devdesk/contracts/engine/contracts.js";
import { discussionFiles } from "./discussion-references.js";
import type { PreparedAttachment } from "../domain/attachments.js";
import { rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { prepareResources } from "../resources/resources.js";
import { prototypeContext } from "../previews/prototypes.js";
import type { MainLive, MainActivity, MainDetail, SessionPreferences, SessionProposal, Task, TaskScope } from "@agent-devdesk/contracts";
import { actorSession } from "../agent/actor-session.js";
import { memoryTools } from "../resources/memory-tools.js";
import { mainPreviewTools } from "../previews/tools.js";
import { ProjectRuntimeManager } from "../agent/project-runtime.js";
import { resolveHarness } from "../agent/harness.js";
import type { runAgent } from "../agent/agent.js";
import { AppError, errorMessage, now, TaskInput } from "../domain/domain.js";
import type { Store } from "../storage/store.js";
import { git, openSpec } from "../workspace/commands.js";
import { proposalFiles, readText, within } from "../workspace/files.js";
import { resolveRoleModel, resolveRoleRun } from "./role-run.js";
import { compactError } from "../agent/session-context.js";
import type { CompactionReceipt } from "@agent-devdesk/contracts/engine/session-context.js";
import { collectMainSessionStats } from "../agent/session-stats.js";
import { assertPlanningFiles, assertProposal, proposalHash, readProgress } from "./proposals.js";
import { targetHead } from "./delivery.js";

const Scope = TaskInput.pick({ title: true, goal: true }).extend({
  verification: z.enum(["web", "non_application"]).optional(),
  criteria: z.array(z.string().trim().min(1).max(2000)).min(1).max(30),
});
type Checks = Pick<Task, "testCommand" | "previewCommand" | "browserSteps">;
type Job = { kind: NonNullable<MainDetail["busy"]>; activity: MainActivity; controller: AbortController; done: Promise<void> };
const changed = () => new AppError(409, "DISCUSSION_CHANGED", "讨论内容已更新，请重新核对范围和提案");

function trackTools(activity: MainActivity, output?: (delta: string) => void): Parameters<typeof runAgent>[2] {
  return (kind, text, data, trace) => {
    // Only accept the projected SDK event, never the task log or raw arguments.
    if (trace) {
      const recent = activity.trace ??= [];
      const previous = recent.findIndex(item => item.id === trace.id);
      if (previous >= 0) recent[previous] = trace;
      else recent.push(trace);
      if (recent.length > 100) recent.shift();
    }
    if (kind === "agent.output_delta") output?.(text);
    if (kind !== "agent.tool_started" || !data || typeof data !== "object" || !("tool" in data)) return;
    if (typeof data.tool !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(data.tool)) return;
    activity.total = (activity.total ?? 0) + 1;
    activity.tools.push(data.tool);
    if (activity.tools.length > 12) activity.tools.shift();
  };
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

const goalOf = (scope: TaskScope) => [scope.goal, "\n验收条件", ...scope.criteria.map(item => "- " + item)].join("\n");

export class Discussions {
  emit: (event: MainLive) => void = () => {};
  private jobs = new Map<string, Job>();
  compute?: import('../compute/service.js').ComputeService;
  private closing = false;
  constructor(private store: Store, private data: string, private agent: typeof runAgent,
    private start: (task: Task) => void, private redact: (value: string) => string, private runtimes = new ProjectRuntimeManager()) {}

  busySessionIds() { return [...this.jobs.keys()]; }
  setPreferences(id: string, preferences: SessionPreferences) {
    this.idle(id);
    this.store.setSessionPreferences(id, preferences);
    return this.detail(id);
  }
  detail(id: string): MainDetail {
    const job = this.jobs.get(id);
    const detail = this.store.mainDetail(id);
    const mainActor = this.store.roles(detail.session.projectId ?? undefined).find(role => role.id === "main");
    const modelId = mainActor?.modelId || (mainActor?.connectionId ? this.store.connection(mainActor.connectionId) : this.store.effectiveModel()).modelId;
    const result: MainDetail = { ...detail, defaults: { modelId, thinkingLevel: mainActor?.thinkingLevel }, busy: job?.kind, activity: job?.activity };
    result.stats = collectMainSessionStats(this.store, this.data, result, job?.activity);
    return result;
  }
  close() {
    this.closing = true;
    const jobs = [...this.jobs.values()];
    for (const job of jobs) job.controller.abort();
    return Promise.allSettled(jobs.map(job => job.done));
  }
  cancel(id: string) { this.jobs.get(id)?.controller.abort(); }
  private idle(id: string) {
    if (this.closing || this.jobs.has(id)) throw new AppError(409, "DISCUSSION_BUSY", "当前会话正在处理请求");
    return this.store.mainDetail(id);
  }
  private launch(id: string, kind: Job["kind"], operation: (signal: AbortSignal, activity: MainActivity) => Promise<void>) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(600_000)]);
    const activity: MainActivity = { startedAt: now(), tools: [] };
    let finished = false;
    const done = Promise.resolve().then(() => operation(signal, activity)).then(() => {
      finished = true;
    }).catch(error => {
      if (activity.stream || activity.trace?.length) {
        const partial = activity.stream ?? "";
        delete activity.stream;
        this.store.chat(id, "assistant", this.redact(partial), undefined, activity);
      }
      const { scope, proposal } = this.store.mainDetail(id);
      const message = controller.signal.aborted ? "已停止" : signal.aborted ? "会话请求超时" : this.redact(errorMessage(error)).slice(-4000);
      this.store.setDiscussion(id, { scope, proposal, error: message });
    }).finally(() => {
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
  private ungroupedActor(preferences?: SessionPreferences) {
    const main = this.store.roles().find(role => role.id === "main");
    const { model, thinkingLevel } = resolveRoleModel(this.store, main, preferences);
    return {
      role: "main" as const, model, thinkingLevel, tools: [], skillPaths: [], extensionPaths: [], extraTools: [],
      instructions: "这是未分组会话。根据对话和用户提供的附件回答。当前没有关联项目，无法读取项目文件或执行任务。",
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
      compute: this.compute, projectId: session.projectId,
      model, role: record.role, instructions: [record.config.instructions, resources.instructions].filter(Boolean).join("\n"), tools: record.config.tools,
      onSkillRead: resources.onSkillRead, onResourcesUsed: resources.onResourcesUsed,
      sessionDir: join(this.data, "sessions", id, record.id), thinkingLevel: record.config.thinkingLevel,
      skillPaths: resources.skills.map(skill => skill.path), extensionPaths: resolveHarness(record.config),
      runtime: this.runtimes.get(session.projectId), memory: resources.memory,
      packageDir: join(this.data, "agent-packages", session.projectId),
      extraTools: memoryTools(this.store, session.projectId, 'main', { runId: record.id, sessionId: id }), recordUsage: this.store.usage.record, prices: this.store.prices,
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
  message(id: string, text: string, files: PreparedAttachment[] = [], references?: ChatReference[], queueId?: string) {
    const { session, scope: previous, messages } = this.idle(id);
    if (!queueId && this.store.queued(id).length) throw new AppError(409, "QUEUE_PENDING", "请先继续或移除待发消息");
    if (session.target !== "main") throw changed();
    const project = session.projectId === null ? null : this.store.project(session.projectId);
    const fileContext = discussionFiles(this.store, id, text, references);
    const mainActor = project ? this.mainActor(id, text, references) : this.ungroupedActor(session.preferences);
    const actor = actorSession(this.store, this.data, id, "main");
    const history = actor.resumeSessionFile ? "" : messages.slice(-30).map(item => item.role + ": " + item.text).join("\n").slice(-48000);
    const message = this.store.db.transaction(() => {
      const attachments = queueId ? this.store.dequeue(id, queueId).attachments : this.store.saveAttachments(files);
      const saved = this.store.chat(id, "user", text, undefined, undefined, attachments);
      this.store.setDiscussion(id, {});
      return saved;
    })();
    return this.launch(id, "chat", async (signal, activity) => {
      const context = this.store.attachmentContext(actor.resumeSessionFile ? [message] : [...messages.slice(-30), message]);
      const stream = trackTools(activity, delta => {
        const text = this.redact(delta);
        const offset = activity.stream?.length ?? 0;
        if (offset + text.length > 120_000) return;
        activity.stream = (activity.stream ?? "") + text;
        this.emit({ sessionId: id, startedAt: activity.startedAt, delta: text, offset });
      });
      const input = { ...mainActor, ...actor, images: context.images, userPrompt: text };
      if (!project) {
        const cwd = join(actor.sessionDir, "workspace");
        mkdirSync(cwd, { recursive: true, mode: 0o700 });
        const prefix = history ? "历史对话\n" + history + "\n当前用户消息\n" : "";
        const output = await this.agent({ ...input, cwd, prompt: prefix + text + context.text, userPromptOffset: prefix.length }, signal, stream);
        signal.throwIfAborted();
        delete activity.stream;
        this.store.chat(id, "assistant", this.redact(output), undefined, activity);
        return;
      }
      const progress = this.store.tasks(project.id).filter(task => task.originMainSessionId === id).slice(-8).map(task => ({
        title: task.title, status: task.status, version: task.goalVersion ?? 1, progress: task.progress,
        error: task.error?.slice(-500), candidate: task.candidateSha, merged: task.mergeSha,
        workers: task.team?.workers.map(({ title, status, evidence }) => ({ title, status, evidence: evidence?.slice(-300) })),
      }));
      let scope: TaskScope | undefined;
      let preview: MainActivity["preview"];
      const promptPrefix = ["本会话任务进度（只读，以最新状态为准）", JSON.stringify(progress), prototypeContext(this.store, id), "历史对话", history, previous ? "上轮待审范围 " + JSON.stringify(previous) : "", "当前用户消息", ""].join("\n");
      const output = await this.agent({ ...input, cwd: project.path,
        extraTools: [...mainActor.extraTools, ...mainPreviewTools(this.store, this.data, project.id, signal)],
        requestProjectPreview: action => {
          if (scope || preview) throw new Error("一次只处理一份范围或项目操作");
          preview = { action, text: text.slice(0, 4000) };
        },
        prompt: promptPrefix + text + fileContext + context.text, userPromptOffset: promptPrefix.length,
        reviewScope: input => {
          if (preview) throw new Error("已有待确认的项目操作");
          const result = Scope.safeParse(JSON.parse(this.redact(JSON.stringify(input))));
          if (!result.success) throw new Error("请提供开发标题、目标和可验证的验收条件");
          scope = { ...result.data, id: randomUUID() };
        },
      }, signal, stream);
      signal.throwIfAborted();
      delete activity.stream;
      if (preview) activity.preview = preview;
      this.store.db.transaction(() => {
        this.store.chat(id, "assistant", this.redact(output), undefined, activity);
        this.store.setDiscussion(id, { scope });
      })();
    });
  }
  plan(id: string, scopeId: string, draftId?: string) {
    const { session, scope, proposal, messages } = this.idle(id);
    const { projectId } = session;
    if (!projectId || !scope || scope.id !== scopeId || proposal?.id !== draftId || proposal?.baseSha) throw changed();
    const mainActor = this.mainActor(id, goalOf(scope));
    const prototype = prototypeContext(this.store, id);
    this.store.setDiscussion(id, { scope, proposal });
    return this.launch(id, "plan", async (signal, activity) => {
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
      const change = "task-" + proposalId.slice(0, 12);
      const draft = join(this.data, "sessions", id, "draft-" + proposalId);
      mkdirSync(dirname(draft), { recursive: true, mode: 0o700 });
      // A detached checkout keeps proposal generation off the user's branch. Only the reviewed files survive.
      if (base) await git(project.path, ["worktree", "add", "--detach", draft, base.sha], signal);
      else mkdirSync(draft, { mode: 0o700 });
      let next: SessionProposal;
      try {
        const cwd = realpathSync(draft);
        await prepareSpec(cwd, signal);
        await openSpec(cwd, ["new", "change", change, "--json"], signal);
        const overview = await openSpec(cwd, ["status", "--change", change, "--json"], signal);
        const folder = join(cwd, "openspec", "changes", change);
        const context = this.store.attachmentContext(messages.slice(-30));
        const summary = await this.agent({ ...mainActor, cwd, proposalDir: folder, images: context.images,
          sourceProject: base ? undefined : project.path,
          prompt: planPrompt(scope.title, goalOf(scope), folder, overview) + prototype + context.text +
            (base ? "" : "\n这是仅供审阅的草稿。原项目只读，请用绝对路径查看原文：" + project.path),
        }, signal, trackTools(activity));
        await openSpec(cwd, ["validate", change, "--type", "change", "--strict", "--no-interactive"], signal);
        await readProgress({ worktree: cwd, changeId: change }, signal);
        next = { ...proposalFiles(folder, 1), verification: scope.verification ?? "web", id: proposalId, prototypeContext: prototype || undefined, summary: this.redact(summary), baseSha: base?.sha, targetBranch: base?.branch };
      } finally {
        if (base) await git(project.path, ["worktree", "remove", "--force", draft]);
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
    const task: Task = {
      id: proposalId, projectId, prototypeContext: proposal.prototypeContext, title: scope.title, goal: goalOf(scope), originMainSessionId: id,
      createdAt, updatedAt: createdAt, status: "review", revision: proposal.revision, ...checks,
      verification: proposal.verification ?? "web",
      deliveryPolicy: { approval: approval ?? "human", evidenceRequired: true },
      changeId: "task-" + proposalId.slice(0, 12), planHash: proposalHash(proposal),
      targetBranch: proposal.targetBranch, baseSha: proposal.baseSha,
    };
    if (task.verification === "non_application" && (checks.previewCommand || checks.browserSteps?.length)) {
      throw new AppError(400, "VERIFICATION_CHANGED", "提案按非应用验收，有页面需求请重新确认范围");
    }
    resolveRoleRun(this.store, task, "taskLead");
    this.store.setDiscussion(id, { scope, proposal });
    return this.launch(id, "confirm", async signal => {
      const checkBase = async () => {
        if (await targetHead(this.store, task, signal) !== proposal.baseSha) {
          throw new AppError(409, "STALE_BASE", "项目提交已变化，请重新讨论并生成提案");
        }
      };
      await checkBase();
      const path = join(this.data, "worktrees", task.id);
      const ref = "agent-devdesk/" + task.id;
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      await git(project.path, ["worktree", "add", "-b", ref, path, task.baseSha!], signal);
      try {
        task.worktree = realpathSync(path);
        task.initialConfigHash = await prepareSpec(task.worktree, signal);
        const folder = join(task.worktree, "openspec", "changes", task.changeId!);
        mkdirSync(folder, { recursive: true });
        if (realpathSync(folder) !== folder) throw new Error("提案目录不能包含符号链接");
        for (const file of proposal.files) {
          const { target } = within(folder, file.path);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, file.content, { flag: "wx" });
        }
        task.progress = await readProgress(task, signal);
        await assertPlanningFiles(task, signal);
        await checkBase();
        assertProposal(task, proposal, folder, true);
        signal.throwIfAborted();
        this.store.db.transaction(() => {
          if (this.store.mainDetail(id).proposal?.id !== proposal.id) throw changed();
          checkPrototype();
          this.store.saveTask(task);
          this.store.saveProposal(task.id, proposal);
          this.store.createSession(projectId, task);
          this.store.setDiscussion(id, {});
          this.store.chat(id, "system", "已创建任务 · " + task.title, task.id);
          this.start(task);
        })();
      } catch (error) {
        await git(project.path, ["worktree", "remove", "--force", path]);
        await git(project.path, ["update-ref", "-d", "refs/heads/" + ref, task.baseSha!]);
        throw error;
      }
      this.store.event(task.id, "task.created", "已从主会话创建任务");
    });
  }
}
