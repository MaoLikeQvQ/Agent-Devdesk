import { ToolContext } from './tool-context.js';
import { requestLogFetch } from "../privacy/request-log-fetch.js";
import { protectModelPayload } from "../privacy/credentials.js";
import { compactSession, recentBudget } from './session-context.js';
import { SummaryBudget, hasCompactableHistory, localOverflow, preservePendingInput, requestBudget } from '../engine/context-budget.js';
import { localModelError, observeModelStream, type WatchModelRequest } from '../engine/model-stream.js';
import { contextPolicy, defaultContext } from '@agent-devdesk/contracts/engine/model-settings.js';
import { openAIStandardRate } from '@agent-devdesk/contracts/engine/long-context.js';
import { ActivityRecorder } from '../activity-trace.js';
import { toolAction } from '../engine/activity.js';
import type { SessionTrace } from '@agent-devdesk/contracts/engine/trace.js';
import { compactionLabels } from '@agent-devdesk/contracts/engine/contracts.js';
import { attachMemoryObserver, memoryExtension, type MemoryContext } from '../resources/memory-context.js';
import { deliveryReport, reportParameters, type DeliveryReport, type LegacyReport } from '../domain/delivery-report.js';
import type { AgentContext } from '../domain/attachments.js';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import type { ProjectRuntime } from './project-runtime.js';
import { builtinRoleSkills, expandUserPrompt, loadHarness, mainStageFile, selectedSkills } from './harness.js';
import { WorkerSubmission } from '../workflow/worker-tools.js';
import { workerShellTool } from './worker-shell.js';
import { basename, dirname, join, relative, resolve } from 'node:path';
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
  type AgentSessionEvent, type SessionEntry, type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { AppError, type ModelSettings } from '../domain/domain.js';
import type { Role } from '@agent-devdesk/contracts';
import { scopeParameters } from '../workflow/task-plan.js';
import { delegationParameters, prepareDelegation } from '../workflow/orchestration.js';
import { permittedTools } from '../domain/roles.js';
import { meteredUsage, type MeteredUsage } from './model-usage.js';
import type { ModelPrices } from './model-prices.js';
import { closePiSession, promptPiSession } from '../pi/session.js';
import { connectionForImages } from '../media/access.js';
import { createModelRuntime } from './model-runtime.js';
import { isGitPath, scopedFileTools, within, workspaceTools } from './agent-workspace.js';
import { sharedWriter, type SharedTask } from '../workspace/shared-task.js';

export type AgentInput = {
  onModelProgress?: () => void;
  commands?: import('../local-commands.js').CommandScope;
  compute?: import('../compute/service.js').ComputeService;
  projectId?: string;
  pi?: { service: import('../pi/service.js').PiCapabilities; scope: import('@agent-devdesk/contracts').PiScope; connectionId?: string };
  manualCompaction?: (result: Awaited<ReturnType<typeof compactSession>>) => void;
  role: Role['id'];
  instructions: string;
  prompt: string;
  images?: AgentContext['images'];
  cwd: string;
  sessionDir: string;
  resumeSessionFile?: string;
  onSessionFile?: (file: string) => void;
  model: ModelSettings;
  skillPaths: string[];
  extensionPaths: string[];
  packageDir?: string;
  userPrompt?: string;
  userPromptOffset?: number;
  tools: Role['tools'];
  thinkingLevel?: Role['thinkingLevel'];
  proposalDir?: string;
  sourceProject?: string;
  recordUsage?: (usage: MeteredUsage) => void;
  prices?: Pick<ModelPrices, 'lookup'>;
  onSkillRead?: (path: string) => void;
  memory?: MemoryContext;
  onResourcesUsed?: () => void;
  writePaths?: string[];
  workerScope?: () => unknown;
  runtime?: ProjectRuntime;
  extraTools?: ToolDefinition[];
  workerShell?: boolean;
  workspaceWorker?: boolean;
  sharedTask?: SharedTask;
  assertWritable?: (path?: string, directory?: boolean) => void;
  delegateWorkers?: (workers: unknown, background?: boolean) => Promise<unknown>;
  onSteerReady?: (steer: (context: AgentContext) => Promise<void>) => void;
  leadTools?: {
    readScope: () => Promise<unknown>;
    runDelivery: (reason: string) => Promise<unknown>;
    submitDelivery: (input: LegacyReport | DeliveryReport) => Promise<unknown>;
  };
  requestProjectPreview?: (action: 'start' | 'stop' | 'restart' | 'prototype') => void;
  reviewScope?: (scope: unknown) => void;
  askUser?: (question: string) => Promise<string | AgentContext>;
};

type Emit = (kind: string, text: string, data?: unknown, trace?: SessionTrace) => void;
type Message = Extract<AgentSessionEvent, { type: 'message_end' }>['message'];

async function projectInstructions(cwd: string): Promise<{ path: string; content: string }[]> {
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const path = await realpath(join(cwd, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (path && within(cwd, path) && !isGitPath(cwd, path)) return [{ path, content: await readFile(path, 'utf8') }];
  }
  return [];
}

function messageText(message: Message | undefined): string {
  return message?.role === 'assistant'
    ? message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    : '';
}

function toolOutput(result: unknown): string {
  if (!result || typeof result !== 'object' || !('content' in result) || !Array.isArray(result.content)) return '';
  return result.content.flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n');
}

function safeText(text: string, apiKey: string): string {
  return (apiKey ? text.replaceAll(apiKey, '[已隐藏]') : text)
    .replace(/((?:authorization["']?\s*[:=]\s*["']?)(?:bearer|basic)\s+)[^\s"',;]+/gi, '$1[已隐藏]')
    .replace(/((?:x-api-key|api[_-]key)["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, '$1[已隐藏]');
}

function formatToolPath(raw: unknown, cwd: string, apiKey: string): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  const resolved = resolve(cwd, trimmed);
  if (within(cwd, resolved)) {
    const rel = relative(cwd, resolved);
    return safeText(rel || '.', apiKey).slice(0, 200);
  }
  const skillMatch = trimmed.match(/(?:builtin-skills|skills)\/([^/]+)(?:\/(.+))?$/);
  if (skillMatch) {
    return safeText(`skill:${skillMatch[1]}${skillMatch[2] ? '/' + skillMatch[2] : ''}`, apiKey).slice(0, 200);
  }
  return safeText(basename(trimmed) || trimmed, apiKey).slice(0, 160);
}

function clipInline(value: unknown, apiKey: string, max = 120): string | undefined {
  if (typeof value !== 'string') return undefined;
  const line = safeText(value, apiKey).replace(/\s+/g, ' ').trim();
  if (!line) return undefined;
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

function describeToolCall(toolName: string, args: unknown, cwd: string, apiKey: string): { summary: string; text: string } {
  const rec = args && typeof args === 'object' ? args as Record<string, unknown> : {};
  if (toolName === 'browser') {
    const summary = toolAction(toolName, rec);
    return { summary, text: summary };
  }
  const lines: string[] = [];
  let summary = toolName;

  if (toolName === 'read' || toolName === 'write' || toolName === 'edit') {
    const target = formatToolPath(rec.path, cwd, apiKey);
    summary = target ? `${toolName} ${target}` : toolName;
    lines.push(`工具：${toolName}`);
    if (target) lines.push(`文件：${target}`);
    if (typeof rec.offset === 'number' || typeof rec.limit === 'number') {
      lines.push(`范围：offset=${rec.offset ?? 1}${typeof rec.limit === 'number' ? `, limit=${rec.limit}` : ''}`);
    }
    if (toolName === 'write' && typeof rec.content === 'string') {
      lines.push(`写入内容：${rec.content.length} 字符`);
    }
    if (toolName === 'edit' && typeof rec.oldText === 'string' && typeof rec.newText === 'string') {
      lines.push(`替换长度：${rec.oldText.length} → ${rec.newText.length} 字符`);
    }
  } else if (toolName === 'bash') {
    const cmd = typeof rec.command === 'string' ? safeText(rec.command, apiKey).trim() : '';
    const firstLine = clipInline(cmd.split(/\r?\n/, 1)[0], apiKey, 110);
    summary = firstLine ? `bash ${firstLine}` : 'bash';
    lines.push('工具：bash');
    if (cmd) lines.push(`命令：\n${cmd.slice(0, 2000)}`);
    if (typeof rec.timeout === 'number') lines.push(`超时：${rec.timeout}s`);
  } else if (toolName === 'grep') {
    const pattern = clipInline(rec.pattern, apiKey, 60);
    const target = formatToolPath(rec.path, cwd, apiKey);
    const glob = clipInline(rec.glob, apiKey, 40);
    summary = `grep ${pattern ? `"${pattern}"` : ''}${target ? ' ' + target : ''}`.trim();
    lines.push('工具：grep');
    if (pattern) lines.push(`搜索词：${pattern}`);
    if (target) lines.push(`目标：${target}`);
    if (glob) lines.push(`文件筛选：${glob}`);
  } else if (toolName === 'find' || toolName === 'ls') {
    const target = formatToolPath(rec.path, cwd, apiKey);
    const pattern = clipInline(rec.pattern, apiKey, 60);
    summary = [toolName, pattern, target].filter(Boolean).join(' ');
    lines.push(`工具：${toolName}`);
    if (target) lines.push(`目录：${target}`);
    if (pattern) lines.push(`匹配：${pattern}`);
  } else if (toolName === 'run_check') {
    const phase = clipInline(rec.phase, apiKey, 30);
    const reason = clipInline(rec.reason, apiKey, 90);
    summary = `run_check${phase ? ` (${phase})` : ''}${reason ? ' · ' + reason : ''}`;
    lines.push(`工具：run_check`);
    if (phase) lines.push(`阶段：${phase}`);
    if (reason) lines.push(`原因：${reason}`);
  } else if (toolName === 'delegate_worker') {
    const items = Array.isArray(rec.workItems) ? rec.workItems : Array.isArray(rec.workers) ? rec.workers : undefined;
    const name = clipInline(rec.name, apiKey, 40);
    const objective = clipInline(rec.objective, apiKey, 80);
    summary = items
      ? `delegate_worker（${items.length} 项分工）`
      : `delegate_worker${name ? ' ' + name : ''}${objective ? ' · ' + objective : ''}`;
    lines.push('工具：delegate_worker');
    if (name) lines.push(`分工名：${name}`);
    if (objective) lines.push(`目标：${objective}`);
    if (items) {
      lines.push(`批量分工（${items.length} 项）：`);
      for (const item of items.slice(0, 8)) {
        if (item && typeof item === 'object') {
          const it = item as Record<string, unknown>;
          const label = clipInline(it.id ?? it.name, apiKey, 40) ?? 'worker';
          const obj = clipInline(it.objective, apiKey, 90) ?? '';
          lines.push(`- ${label}${obj ? `：${obj}` : ''}`);
        }
      }
    }
  } else if (toolName === 'update_plan_progress') {
    const idx = typeof rec.index === 'number' ? rec.index : undefined;
    const checked = typeof rec.checked === 'boolean' ? rec.checked : undefined;
    summary = `update_plan_progress${idx !== undefined ? ` #${idx}` : ''}${checked !== undefined ? (checked ? ' ✓' : ' ✗') : ''}`;
    lines.push('工具：update_plan_progress');
    if (idx !== undefined) lines.push(`清单项：#${idx}`);
    if (checked !== undefined) lines.push(`状态：${checked ? '已完成' : '未完成'}`);
    const note = clipInline(rec.note ?? rec.evidence, apiKey, 200);
    if (note) lines.push(`说明：${note}`);
  } else {
    const extraKeys = ['path', 'query', 'question', 'reason', 'title', 'summary', 'status', 'phase', 'url', 'id', 'name'];
    const hints: string[] = [];
    lines.push(`工具：${toolName}`);
    for (const key of extraKeys) {
      const val = key === 'path' ? formatToolPath(rec[key], cwd, apiKey) : clipInline(rec[key], apiKey, 120);
      if (val) {
        if (hints.length < 2) hints.push(val);
        lines.push(`${key}：${val}`);
      }
    }
    if (hints.length) summary = `${toolName} ${hints.join(' · ')}`;
  }

  return {
    summary: summary.slice(0, 160),
    text: lines.length > 1 ? lines.join('\n') : `执行 ${summary}`,
  };
}

function observeEvents(emit: Emit, apiKey: string, cwd: string, recorder: ActivityRecorder, signal: AbortSignal, progress?: () => void): (event: AgentSessionEvent) => void {
  let pendingText = '';
  let draft = false;
  const activeTools = new Map<string, string>();

  return event => {
    if (event.type === 'message_update') progress?.();
    if (event.type === 'message_start' && event.message.role === 'assistant') draft = false;
    if (event.type === 'auto_retry_start') {
      const { attempt, maxAttempts, delayMs } = event;
      emit('agent.retry_scheduled', `模型请求中断，${Math.ceil(delayMs / 1000)} 秒后重试（${attempt}/${maxAttempts}）`, {
        attempt, maxAttempts, delayMs, discardDraft: draft,
      });
    }
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      if (event.assistantMessageEvent.delta) draft = true;
      pendingText += event.assistantMessageEvent.delta;
      if (apiKey) pendingText = pendingText.replaceAll(apiKey, '[已隐藏]');
      let retained = Math.min(pendingText.length, Math.max(0, apiKey.length - 1));
      while (retained && !apiKey.startsWith(pendingText.slice(-retained))) retained--;
      const advance = pendingText.length - retained;
      if (advance) emit('agent.output_delta', safeText(pendingText.slice(0, advance), apiKey));
      pendingText = pendingText.slice(advance);
    }
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      if (pendingText) emit('agent.output_delta', safeText(pendingText, apiKey));
      pendingText = '';
      const text = messageText(event.message);
      if (text && event.message.stopReason !== 'error' && event.message.stopReason !== 'aborted')
        emit('agent.message_completed', safeText(text, apiKey));
    }
    if (event.type === 'compaction_start' || event.type === 'compaction_end') {
      const trace = recorder.compact(event);
      const label = trace.status === 'running' ? compactionLabels.compaction_start
        : trace.status === 'completed' ? compactionLabels.compaction_done
        : trace.status === 'cancelled' ? '上下文压缩已停止'
        : trace.outputLimit ? compactionLabels.compaction_limit : compactionLabels.compaction_failed;
      emit('agent.' + event.type, label, undefined, trace);
    }
    if (event.type === 'tool_execution_start') {
      const path = ['read', 'edit', 'write'].includes(event.toolName) ? event.args?.path : undefined;
      const trace = recorder.start(event);
      const described = trace.hasLocalCommand
        ? { summary: trace.command ?? trace.name, text: trace.command ?? trace.name }
        : describeToolCall(event.toolName, event.args, cwd, apiKey);
      activeTools.set(event.toolCallId, described.summary);
      emit('agent.tool_started', described.text, {
        tool: event.toolName, id: event.toolCallId, summary: described.summary,
        file: typeof path === 'string' ? safeText(basename(path), apiKey).slice(0, 160) : undefined,
      }, trace);
    }
    if (event.type === 'tool_execution_update' && !recorder.update(event) && event.toolName === 'bash') {
      const output = toolOutput(event.partialResult);
      if (output) emit('agent.tool_updated', safeText(output, apiKey).slice(-4_000), {
        tool: event.toolName, id: event.toolCallId, summary: activeTools.get(event.toolCallId),
      });
    }
    if (event.type === 'tool_execution_end') {
      const trace = recorder.end(event, signal.aborted);
      const summary = trace?.browserAction === 'handoff' && !event.isError ? '浏览器 · 交给用户验证'
        : activeTools.get(event.toolCallId) ?? event.toolName;
      activeTools.delete(event.toolCallId);
      // Browser errors can echo form values, selectors and full URLs.
      const output = !trace?.hasLocalCommand && (event.toolName === 'bash' || (event.isError && event.toolName !== 'browser'))
        ? toolOutput(event.result) : '';
      const failed = event.isError || trace?.status === 'failed';
      emit('agent.tool_completed', safeText(output, apiKey).slice(-8_000) || (failed ? `${summary} 执行失败` : `${summary} 执行完成`), {
        tool: event.toolName, id: event.toolCallId, summary, success: !failed,
      }, trace);
    }
  };
}

export type LiveActor = {
  capabilities?: import('../pi/session.js').SessionCapabilities;
  id: string;
  file?: string;
  session: Awaited<ReturnType<typeof createAgentSession>>['session'];
  sessionManager: SessionManager;
  resourceLoader: DefaultResourceLoader;
  active: { output?: ToolContext; summaryLimited: boolean; input: AgentInput; signal: AbortSignal; tools: Map<string, ToolDefinition> };
  recordUsage: (entry: SessionEntry | undefined) => void;
};

export async function runAgent(input: AgentInput, signal: AbortSignal, emit: Emit): Promise<string> {
  signal.throwIfAborted();
  // Local compatibility endpoints often use short dummy values as their API key.
  const secret = input.model.apiKey.length >= 8 ? input.model.apiKey : '';
  const redact = (text: string) => safeText(text, secret);
  try {
    const cwd = await realpath(input.cwd);
    if (input.writePaths && cwd !== resolve(input.cwd)) throw new Error('工作区路径已变化，请重新核对');
    if (input.role === 'worker' && !input.writePaths) throw new Error('Worker 必须提供授权范围');
    const writeRoot = input.role !== 'main' ? cwd : input.role === 'main' && input.proposalDir
      ? await realpath(resolve(cwd, input.proposalDir))
      : undefined;
    if (input.role === 'main' && writeRoot && (writeRoot === cwd || !within(cwd, writeRoot))) {
      throw new Error('提案目录必须位于任务工作区内');
    }
    const scopedTools = permittedTools(input.role, input.tools).filter(tool => writeRoot || (tool !== 'write' && tool !== 'edit'));
    const tools: string[] = scopedTools.filter(tool => {
      // Shared tasks run their configured checks through the service. A raw
      // shell could bypass ownership tracking and mutate the user's index.
      if (input.sharedTask && tool === 'bash') return false;
      if (!input.writePaths) return true;
      if (tool === 'bash') return input.role === 'worker' && input.workerShell !== false && input.writePaths.length > 0;
      return input.writePaths.length > 0 || (tool !== 'write' && tool !== 'edit');
    });
    const delegate = input.role === 'taskLead' && !input.writePaths ? input.delegateWorkers : undefined;
    if (delegate) tools.push('delegate_worker');
    const reviewScope = input.role === 'main' ? input.reviewScope : undefined;
    const resolving = input.role === 'taskLead' && !!input.writePaths?.length;
    const askUser = input.role !== 'worker' && !reviewScope && (!input.writePaths || resolving) ? input.askUser : undefined;
    const answered = new Set<string>();
    if (askUser) tools.push('ask_user');
    if (reviewScope) tools.push('review_task_scope');
    const lead = input.role === 'taskLead' && !input.reviewScope ? input.leadTools : undefined;
    const preview = input.role === 'main' && input.reviewScope ? input.requestProjectPreview : undefined;
    const workerScope = input.role === 'worker' ? input.workerScope : undefined;
    if (lead || workerScope) tools.push('read_scope');
    if (lead) tools.push('run_delivery', 'submit_delivery');
    if (preview) tools.push('request_project_preview');
    const agentDir = join(input.sessionDir, 'resources');
    await mkdir(agentDir, { recursive: true, mode: 0o700 });
    const [skillPaths, { extensionPaths, promptPaths, themePaths }, agentsFiles] = await Promise.all([
      Promise.all(input.skillPaths.map(async path => {
        // Normalize the workspace alias (e.g. /var on macOS), never a changed skill link.
        const target = resolve(cwd, path);
        const expected = within(input.cwd, target) ? resolve(cwd, relative(input.cwd, target)) : target;
        if (await realpath(expected) !== expected) throw new Error('所选技能的目录已变化，请刷新技能列表');
        return expected;
      })),
      loadHarness(input.writePaths && input.role !== 'worker' ? [] : input.extensionPaths, input.packageDir ?? agentDir, signal),
      input.workspaceWorker ? [] : projectInstructions(input.sourceProject ?? cwd),
    ]);
    const skillRoots = new Set<string>();
    const stage = input.proposalDir ? 'propose' : reviewScope ? 'explore' : undefined;
    const stageFile = input.role === 'main' && stage && tools.includes('read') && !input.writePaths
      ? mainStageFile(input.extensionPaths[0], stage) : undefined;
    const builtinSkills = tools.includes('read')
      ? builtinRoleSkills(input.extensionPaths[0], input.role) : [];
    const customTools: ToolDefinition[] = reviewScope ? [{
        name: "review_task_scope", label: "确认开发范围",
        description: "在需要正式任务时提交范围。按增删行数、文件数量、模块跨度、风险和验证成本综合判断，局部修改优先使用本轮会话工具。单一成果省略 tasks，用待办组织步骤。只有多个可独立交付和验收的成果才拆为 tasks，各含 independentOutcome、key、dependsOn、title、goal、criteria、verification。自行决定分工。",
        parameters: Type.Unsafe(scopeParameters),
        execute: async (_callId, params) => {
          signal.throwIfAborted();
          reviewScope(params);
          return { content: [{ type: "text" as const, text: "已提交范围，等待用户确认。简短回复即可。" }], details: {} };
        },
      }] : askUser ? [{
        name: "ask_user", label: "向用户提问", executionMode: "sequential",
        description: input.sharedTask
          ? "只有业务取舍、必要资料或超出原范围的授权必须由用户决定时才提问。检查超时、预览故障或工具报错请先自主诊断；文字答复不会改变工具权限。"
          : "只在必须由用户澄清或作出决定才能继续时提问。收到答复后继续当前角色工作。",
        parameters: input.sharedTask ? Type.Object({
          reason: Type.Union([Type.Literal("business_decision"), Type.Literal("missing_information"), Type.Literal("scope_change")]),
          question: Type.String({ minLength: 1, maxLength: 6000 }),
        }, { additionalProperties: false }) : Type.Object({ question: Type.String({ minLength: 1, maxLength: 6000 }) }),
        execute: async (_callId, params) => {
          signal.throwIfAborted();
          if (typeof params !== "object" || params === null || !("question" in params) || typeof params.question !== "string") {
            throw new Error("请提供要向用户确认的问题");
          }
          const question = params.question.trim();
          if (!question || question.length > 6000) throw new Error("问题需要 1 到 6000 字符");
          if (input.sharedTask) {
            if (!("reason" in params) || !["business_decision", "missing_information", "scope_change"].includes(String(params.reason)))
              throw new Error("请先自主诊断技术问题，只有必须由用户决定的事项才能提问");
            if (answered.has(question)) throw new Error("用户已经答复该问题，请使用原答复继续处理");
          }
          const answer = await askUser(question);
          answered.add(question);
          const { text, images } = typeof answer === 'string' ? { text: answer, images: [] } : answer;
          return { content: [{ type: "text" as const, text }, ...images], details: { answered: true } };
        },
      }] : [];
    if (preview) customTools.push({
      name: "request_project_preview", label: "请求项目预览操作", executionMode: "sequential",
      description: "仅在用户明确要求时请求启动、停止、重启项目预览或制作交互原型，实际操作由用户确认。",
      parameters: Type.Object({
        action: Type.Union([Type.Literal("start"), Type.Literal("stop"), Type.Literal("restart"), Type.Literal("prototype")]),
      }, { additionalProperties: false }),
      execute: async (_callId, params) => {
        signal.throwIfAborted();
        preview((params as { action: Parameters<typeof preview>[0] }).action);
        return { content: [{ type: "text", text: "本轮成功结束后将请求用户在预览面板确认，尚未执行。" }], details: {} };
      },
    });
    const result = (value: unknown) => ({
      content: [{ type: "text" as const, text: JSON.stringify(value ?? null) }], details: {},
    });
    if (lead || workerScope) {
      customTools.push({
        name: "read_scope", label: "读取任务范围", executionMode: input.sharedTask ? "parallel" : "sequential",
        description: "读取当前任务范围和验收条件，核对交付目标。",
        parameters: Type.Object({}, { additionalProperties: false }),
        execute: async () => {
          signal.throwIfAborted();
          return result(lead ? await lead.readScope() : workerScope!());
        },
      });
    }
    if (lead) {
      const requiredText = Type.String({ minLength: 1, pattern: "\\S" });
      customTools.push({
        name: "run_delivery", label: "执行交付验证", executionMode: "sequential",
        description: input.sharedTask
          ? "说明原因，由服务执行当前项目快照验证，不归档或合入。根据回执决定是否修复并重试。"
          : "说明原因，由服务对当前工作区执行受控归档、检查和验证。根据回执决定是否修复并重试。",
        parameters: Type.Object({ reason: requiredText }, { additionalProperties: false }),
        execute: async (_callId, params) => {
          signal.throwIfAborted();
          return result(await lead.runDelivery((params as { reason: string }).reason));
        },
      }, {
        name: "submit_delivery", label: "提交交付结果", executionMode: "sequential",
        description: "使用最新回执提交摘要、使用方法、限制、未验证项和至少一项证据。按 read_scope.evidenceRefs 引用真实检查或登记文件，补充标题和说明。提交不执行合入。",
        parameters: reportParameters,
        execute: async (_callId, params) => {
          signal.throwIfAborted();
          return result(await lead.submitDelivery(deliveryReport.parse(params)));
        },
      });
    }
    const writer = input.sharedTask && sharedWriter(input.sharedTask, cwd, signal, input.assertWritable);
    if (input.writePaths || writer) customTools.push(...scopedFileTools(cwd, input.writePaths ?? ['.'], skillRoots, signal, writer)
      .filter(tool => tools.includes(tool.name)));
    if (delegate) customTools.push({
      name: "delegate_worker", label: "分派工作", executionMode: "sequential",
      description: "顶层只传 workItems，分派一项也用数组。每项填写 id、name、单行 objective、assignment、thinkingLevel、dependencies、acceptanceCriteria、expectedArtifacts、ownedPaths。立即返回，使用 wait_workers 等待。空 ownedPaths 独占工作树，禁止写入 Git 元数据和 OpenSpec。可选 skillIds 来自 read_scope.workerSkills。",
      parameters: Type.Unsafe(delegationParameters),
      prepareArguments: prepareDelegation,
      execute: async (_callId, params) => {
        signal.throwIfAborted();
        const request = prepareDelegation(params);
        const team = await delegate(request, true);
        return { content: [{ type: "text", text: JSON.stringify(team) }], details: {} };
      },
    });
    const submission = input.role === 'worker' && !input.workspaceWorker ? new WorkerSubmission() : undefined;
    if (submission) {
      tools.push(submission.tool.name);
      customTools.push(submission.tool);
    }
    if (input.role === 'worker' && tools.includes('bash')) customTools.push(workerShellTool(cwd, signal));
    const capabilities = input.pi?.service.prepare(input.pi.scope, input.role,
      input.role === 'main' ? connectionForImages(input.model, input.pi.connectionId) : undefined);
    const extras = input.extraTools ?? [];
    for (const tool of capabilities?.filter(extras) ?? extras) {
      if (tools.includes(tool.name)) throw new Error('角色工具名称重复 ' + tool.name);
      tools.push(tool.name);
      customTools.push(tool);
    }
    tools.push(...(capabilities?.names ?? []));
    const output = input.sharedTask && (delegate || workerScope) ? new ToolContext() : undefined;
    if (output) {
      tools.push(output.tool.name);
      customTools.push(output.tool);
    }
    const bindings = new Map(customTools.map(tool => [tool.name, tool]));
    const create = async () => {
      const active = { input, signal, tools: bindings, output, summaryLimited: false };
      const { model: base, modelRuntime } = await createModelRuntime(input.model, signal, input.thinkingLevel);
      // Main 与 TaskLead 保留扩展思考强度映射，Worker 使用模型原生支持的档位。
      const model = input.role === 'worker' ? base : {
        ...base, thinkingLevelMap: { ...base.thinkingLevelMap, xhigh: 'xhigh', max: 'max' },
      };
      // Pi triggers strictly above window - reserve. Include the configured boundary.
      const { threshold, longContextLimit } = contextPolicy(model.id, model.baseUrl, model.contextWindow, {
        ...defaultContext, costProtection: input.model.costProtection,
      });
      const protect = longContextLimit !== null && input.model.costProtection !== false;
      let compacted = false;
      let pendingOverflow = false;
      const reserveTokens = model.contextWindow - (threshold ?? model.contextWindow) + 1;
      const summaryBudget = new SummaryBudget();
      const settingsManager = SettingsManager.inMemory({
        cacheWarming: capabilities?.controls.cacheWarming ?? 'off',
        compaction: { enabled: true, reserveTokens, keepRecentTokens: recentBudget(model.contextWindow) },
      }, { projectTrusted: false });
      const skills = selectedSkills(cwd, agentDir, skillPaths);
      const selectedNames = new Set(skills.skills.map(skill => skill.name));
      const activeBuiltinSkills = builtinSkills.filter(skill => !selectedNames.has(skill.name));
      const builtinSection = activeBuiltinSkills.length
        ? '角色内置默认技能（已默认启用，无需在界面分配；进入对应场景时请默认优先用 read 读取并遵循，同目录参考资料也可直接读取）：\n' +
          activeBuiltinSkills.map(skill => `- ${skill.name}（${skill.purpose}）：${skill.file}`).join('\n')
        : '';
      const resourceLoader = new DefaultResourceLoader({
        cwd, agentDir, settingsManager,
        noSkills: true,
        noExtensions: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        skillsOverride: () => skills,
        additionalPromptTemplatePaths: promptPaths,
        additionalThemePaths: themePaths,
        additionalExtensionPaths: extensionPaths,
        appendSystemPromptOverride: () => [
          input.instructions,
          builtinSection,
          stageFile ? `Main 的 OpenSpec 阶段资源（openspec-${stage}）：${stageFile}` : '',
        ].filter(section => section.trim()),
        agentsFilesOverride: () => ({ agentsFiles }),
        extensionFactories: [...(capabilities?.factories ?? []), {
          name: 'agent-devdesk-context', hidden: true, factory: pi => {
            pi.on('context', event => active.output?.project(event));
            if (protect) pi.on('message_start', ({ message }) => {
              if (message.role === 'user' || message.role === 'toolResult') {
                compacted = false;
                pendingOverflow = false;
              }
            });
            pi.on('session_before_compact', event => {
              if (active.summaryLimited) return { cancel: true };
              if (protect && event.reason !== 'manual') {
                if (compacted) return { cancel: true };
                compacted = true;
                if (pendingOverflow && !preservePendingInput(event)) return { cancel: true };
              }
              // Large windows should not increase the SDK's summary generation budget.
              summaryBudget.prepare(event, Math.min(16_384, reserveTokens));
            });
          },
        }, {
          name: 'agent-devdesk-memory', hidden: true, factory: memoryExtension(() => active.input.memory),
        }, {
          name: 'agent-devdesk-workspace',
          hidden: true,
          factory: workspaceTools({ cwd, tools, writeRoot, skillRoots, sourceProject: input.sourceProject, writePaths: input.writePaths,
            get signal() { return active.signal },
            get onSkillRead() { return active.input.onSkillRead },
            get assertWritable() { return active.input.assertWritable },
          }),
        }],
      });
      await resourceLoader.reload();
      const failures = [
        ...resourceLoader.getExtensions().errors.map(entry => entry.error),
        ...[resourceLoader.getSkills(), resourceLoader.getPrompts(), resourceLoader.getThemes()]
          .flatMap(item => item.diagnostics.filter(entry => entry.type === 'error').map(entry => entry.message)),
      ];
      if (failures.length) throw new Error(`角色资源加载失败：${failures.join('；')}`);
      for (const skill of resourceLoader.getSkills().skills) skillRoots.add(await realpath(skill.baseDir));
      if (skillPaths.some(path => !skillRoots.has(path))) {
        throw new Error('部分所选 Skill 未能加载，请核对 SKILL.md 和同名资源');
      }
      // Read permits this exact file only. It is independent of all selected skill directories.
      if (stageFile) skillRoots.add(stageFile);
      for (const skill of activeBuiltinSkills) skillRoots.add(skill.dir);
      signal.throwIfAborted();

      const sessionManager = input.workspaceWorker ? SessionManager.inMemory(cwd) : input.resumeSessionFile
        ? SessionManager.open(input.resumeSessionFile, input.sessionDir, cwd)
        : SessionManager.create(cwd, input.sessionDir);
      const file = sessionManager.getSessionFile();

      let pricing = input.model.pricing ?? openAIStandardRate(model.id, model.baseUrl);
      let pendingUsage: SessionEntry[] | undefined;
      if (!pricing && input.recordUsage && input.prices) {
        pendingUsage = [];
        // UsageStore can fill an unpriced row by ID without counting its tokens twice.
        // A slow catalog download must not hold up the model reply or cancellation.
        void input.prices.lookup(input.model.modelId, new URL(input.model.baseUrl).hostname).then(result => {
          pricing = result.match?.pricing;
          if (pricing) pendingUsage?.forEach(recordUsage);
        }).catch(() => console.warn('本次模型费用未能补记')).finally(() => { pendingUsage = undefined; });
      }
      // Persist a redacted transcript even when a provider reflects the key in an error response.
      const appendMessage = sessionManager.appendMessage.bind(sessionManager);
      function recordUsage(entry: SessionEntry | undefined) {
        if (!entry || !active.input.recordUsage) return;
        const usage = meteredUsage(sessionManager.getSessionId(), entry, pricing, input.model);
        if (!usage) return;
        active.input.recordUsage(usage);
        if (!pricing) pendingUsage?.push(entry);
      }
      sessionManager.appendMessage = message => {
        const entryId = appendMessage(JSON.parse(JSON.stringify(message, (_key, value: unknown) =>
          typeof value === 'string' ? redact(value) : value)) as typeof message);
        if (message.role === 'assistant') recordUsage(sessionManager.getEntry(entryId));
        if (message.role === 'toolResult' && (message.toolName === 'read_memory' || message.toolName === 'read_knowledge') && !message.isError) {
          try { active.input.memory?.read(entryId, message.toolCallId, message.details); }
          catch { console.warn('记忆读取记录未能保存'); }
        }
        return entryId;
      };
      const { session } = await createAgentSession({
        cwd, agentDir, model, modelRuntime, tools, resourceLoader, settingsManager, sessionManager,
        thinkingLevel: input.thinkingLevel ?? 'off',
        customTools: [...(capabilities?.tools ?? []), ...customTools.map((tool): ToolDefinition => ({
          ...tool,
          // Pi serializes the whole batch if any member requires ordering.
          executionMode: input.sharedTask && (tool.name === 'write' || tool.name === 'edit')
            ? 'sequential' : tool.executionMode,
          execute: (...args) => {
            active.signal.throwIfAborted();
            return active.tools.get(tool.name)!.execute(...args);
          },
        }))],
      });
      try {
        await session.bindExtensions({});
        capabilities?.bind(session, tools);
        if (capabilities && capabilities.controls.cacheWarming !== 'off') session.subscribe(event => {
          if (event.type === 'entry_appended' && event.entry.type === 'usage' && event.entry.kind === 'cache_warm')
            recordUsage(event.entry);
        });
      } catch (error) {
        await closePiSession(session);
        throw error;
      }
      {
        const stream = session.agent.streamFunction;
        const retry = settingsManager.getRetryEnabled();
        session.agent.streamFunction = (current, context, options) => {
          const { compute, projectId, model, role } = active.input;
          const routing = projectId && compute?.canUse(projectId);
          const sessionId = sessionManager.getSessionId();
          const local = compute?.requestLogs?.enabled
            ? requestLogFetch(compute.requestLogs, model.modelId, model.apiKey, options?.fetch, { projectId, sessionId }) : options?.fetch;
          const fetchFor = (watch?: WatchModelRequest) => {
            // Wrap the actual send, not the route's admission or fallback decision.
            const send = local ?? fetch;
            const direct: typeof fetch | undefined = watch ? (input, init) => watch(() => send(input, init)) : local;
            return (projectId && compute?.fetchFor(projectId, model, direct, sessionId, sessionId, watch)) || direct;
          };
          if (settingsManager.getRetryEnabled() !== (routing ? false : retry))
            settingsManager.applyOverrides({ retry: { enabled: routing ? false : retry } });
          // Pi can proceed to the full prompt after a failed threshold summary.
          if (active.summaryLimited && options?.signal && options.signal === session.agent.signal)
            return localModelError(current, compactionLabels.compaction_limit);
          const summary = summaryBudget.request(current, context, options);
          const run = (requestSignal = options?.signal, providerEvent?: (data: unknown) => void,
            watch?: WatchModelRequest) => stream(current, summary.context, {
            ...options,
            ...summary.options,
            signal: requestSignal,
            onProviderStreamEvent: providerEvent ? (data, currentModel) => {
              providerEvent(data);
              return options?.onProviderStreamEvent?.(data, currentModel);
            } : options?.onProviderStreamEvent,
            fetch: fetchFor(watch),
            ...(routing ? { maxRetries: 0 } : {}),
            onPayload: async (payload, currentModel) => {
              const transformed = await options?.onPayload?.(payload, currentModel);
              return protectModelPayload(transformed ?? payload, model.apiKey);
            },
          });
          const background = role === 'worker' || role === 'taskLead';
          const recoverResponses = !routing && current.api === 'openai-responses';
          if (!options?.signal || options.signal !== session.agent.signal || (!background && !recoverResponses)) return run();
          return observeModelStream({
            model: current, parentSignal: options.signal, intervene: background ? 'stall-only' : false, recoverResponses,
            run: (signal, _progress, providerEvent, watch) => run(signal, providerEvent, watch),
          });
        };
      }
      attachMemoryObserver(session.agent, () => active.input.memory);
      if (protect) {
        // The SDK can check the threshold before the latest input is included.
        // Only the live turn can request a retry, never the summary itself.
        const stream = session.agent.streamFunction;
        session.agent.streamFunction = (current, context, options) => {
          if (options?.signal && options.signal === session.agent.signal && !options.signal.aborted &&
            settingsManager.getCompactionEnabled() && !compacted && !pendingOverflow &&
            requestBudget(current, context, defaultContext.thresholdPercent).reached &&
            hasCompactableHistory(sessionManager, settingsManager.getCompactionKeepRecentTokens(current))) {
            pendingOverflow = true;
            return localModelError(current, localOverflow);
          }
          return stream(current, context, options);
        };
      }
      submission?.bind(session);
      return { id: randomUUID(), session, sessionManager, file, resourceLoader, active, recordUsage, capabilities };
    };
    const run = async (actor: LiveActor, reused: boolean) => {
      const { session, sessionManager, resourceLoader, recordUsage } = actor;
      Object.assign(actor.active, { input, signal, tools: bindings, output, summaryLimited: false });
      if (actor.file) input.onSessionFile?.(actor.file);
      let aborting: Promise<void> | undefined;
      const abort = () => { aborting ??= session.abort(); };
      const recorder = new ActivityRecorder(cwd, input.model.apiKey, resourceLoader.getSkills().skills, input.commands, input.role === 'main');
      let completed = false;
      const observe = observeEvents((kind, text, data, trace) => {
        if (trace?.kind === 'compaction' && trace.outputLimit) actor.active.summaryLimited = true;
        emit(kind, text, data, trace);
      }, secret, cwd, recorder, signal, input.onModelProgress);
      const unsubscribe = session.subscribe(event => {
        // Threshold maintenance may run after a valid final answer.
        if (event.type === 'message_end' && event.message.role === 'assistant')
          completed = event.message.stopReason === 'stop';
        observe(event);
      });
      signal.addEventListener('abort', abort, { once: true });
      try {
        signal.throwIfAborted();
        if (input.manualCompaction) {
          input.manualCompaction(await compactSession(session, signal));
          return '';
        }
        emit('agent.session_started', 'Pi 会话已启动', {
          actorId: actor.id, reused, sessionId: sessionManager.getSessionId(),
          file: sessionManager.getSessionFile(),
          skills: resourceLoader.getSkills().skills.map(skill => skill.name),
          tools: session.getActiveToolNames(),
          thinkingLevel: session.thinkingLevel,
        });
        input.onResourcesUsed?.();
        input.onSteerReady?.(async ({ text, images }) => {
          signal.throwIfAborted();
          await session.steer("用户补充（限已批准范围）\n" + text, images);
        });
        await promptPiSession(session, await expandUserPrompt(input, resourceLoader.getPrompts().prompts), {
          images: input.images,
          expandPromptTemplates: false,
          preflightResult: () => signal.throwIfAborted(),
        });
        signal.throwIfAborted();
        if (actor.active.summaryLimited && !completed) throw new Error(compactionLabels.compaction_limit);
        const final = session.messages.findLast(message => message.role === 'assistant');
        if (final?.stopReason === 'error' || final?.stopReason === 'aborted') {
          if (final.errorMessage === localOverflow) throw new Error('达到压缩阈值，上下文压缩未完成');
          throw new Error(final.errorMessage || '模型未能完成本轮执行');
        }
        if (final?.stopReason === 'length') throw new Error('模型输出达到长度限制，当前回复未完成');
        const report = submission?.result();
        if (report) return JSON.stringify({ status: report.status, summary: redact(report.summary) });
        const output = redact(messageText(final)).trim();
        if (!output) throw new Error(actor.active.summaryLimited ? compactionLabels.compaction_limit : '本轮运行没有返回可用的助手消息');
        return output;
      } finally {
        signal.removeEventListener('abort', abort);
        try {
          await aborting;
        } finally {
          unsubscribe();
          recorder.close();
          for (const entry of sessionManager.getEntries()) {
            if (entry.type === 'compaction' || entry.type === 'branch_summary') recordUsage(entry);
          }
        }
      }
    };
    if (input.runtime && input.onSessionFile && input.role !== 'worker') {
      const files = [...promptPaths, ...themePaths, ...extensionPaths, ...extensionPaths.map(path => join(dirname(path), 'instructions.md')),
        ...skillPaths.map(path => join(path, 'SKILL.md'))];
      const signature = createHash('sha256').update(JSON.stringify([
        input.sessionDir, cwd, input.model, input.instructions, input.thinkingLevel, tools,
        // The transcript may continue across runs, but Pi tools capture the usage owner when registered.
        capabilities?.scope, capabilities?.revision, input.pi?.connectionId, writeRoot, input.sourceProject, stageFile,
        input.extensionPaths, agentsFiles, files.map(path => [path, statSync(path, { throwIfNoEntry: false })?.mtimeMs]),
        customTools.map(({ name, parameters, description }) => [name, parameters, description]),
      ])).digest('hex');
      return await input.runtime.use(input.role + '/' + dirname(input.sessionDir), input.resumeSessionFile, signature, create, run);
    }
    const actor = await create();
    try { return await run(actor, false); }
    finally { await closePiSession(actor.session); }
  } catch (error) {
    if (input.manualCompaction && error instanceof AppError && error.code.startsWith('COMPACT_')) throw error;
    signal.throwIfAborted();
    throw new Error(redact(error instanceof Error ? error.message : String(error)));
  }
}
