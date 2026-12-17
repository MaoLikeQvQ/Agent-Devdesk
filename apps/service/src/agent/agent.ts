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
import type { ModelSettings } from '../domain/domain.js';
import type { Role } from '@agent-devdesk/contracts';
import { delegationParameters, prepareDelegation } from '../workflow/orchestration.js';
import { permittedTools } from '../domain/roles.js';
import { meteredUsage, type MeteredUsage } from './model-usage.js';
import type { ModelPrices } from './model-prices.js';
import { createModelRuntime } from './model-runtime.js';
import { isGitPath, scopedFileTools, within, workspaceTools } from './agent-workspace.js';

export type AgentInput = {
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
  assertWritable?: () => void;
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

type Emit = (kind: string, text: string, data?: unknown) => void;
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

function observeEvents(emit: Emit, apiKey: string): (event: AgentSessionEvent) => void {
  let pendingText = '';

  return event => {
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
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
      if (text) emit('agent.message_completed', safeText(text, apiKey));
    }
    if (event.type === 'tool_execution_start') {
      const path = ['read', 'edit', 'write'].includes(event.toolName) ? event.args?.path : undefined;
      emit('agent.tool_started', `执行 ${event.toolName}`, {
        tool: event.toolName, id: event.toolCallId,
        file: typeof path === 'string' ? safeText(basename(path), apiKey).slice(0, 160) : undefined,
      });
    }
    if (event.type === 'tool_execution_update' && event.toolName === 'bash') {
      const output = toolOutput(event.partialResult);
      if (output) emit('agent.tool_updated', safeText(output, apiKey).slice(-4_000), {
        tool: event.toolName, id: event.toolCallId,
      });
    }
    if (event.type === 'tool_execution_end') {
      const output = event.isError || event.toolName === 'bash' ? toolOutput(event.result) : '';
      emit('agent.tool_completed', safeText(output, apiKey).slice(-8_000) || (event.isError ? `${event.toolName} 执行失败` : `${event.toolName} 执行完成`), {
        tool: event.toolName, id: event.toolCallId, success: !event.isError,
      });
    }
  };
}

export type LiveActor = {
  id: string;
  file?: string;
  session: Awaited<ReturnType<typeof createAgentSession>>['session'];
  sessionManager: SessionManager;
  resourceLoader: DefaultResourceLoader;
  active: { input: AgentInput; signal: AbortSignal; tools: Map<string, ToolDefinition> };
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
      if (!input.writePaths) return true;
      if (tool === 'bash') return input.role === 'worker' && input.workerShell !== false && input.writePaths.length > 0;
      return input.writePaths.length > 0 || (tool !== 'write' && tool !== 'edit');
    });
    const delegate = input.role === 'taskLead' && !input.writePaths ? input.delegateWorkers : undefined;
    if (delegate) tools.push('delegate_worker');
    const reviewScope = input.role === 'main' ? input.reviewScope : undefined;
    const askUser = input.role !== 'worker' && !reviewScope && !input.writePaths ? input.askUser : undefined;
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
      projectInstructions(input.sourceProject ?? cwd),
    ]);
    const skillRoots = new Set<string>();
    const stage = input.proposalDir ? 'propose' : reviewScope ? 'explore' : undefined;
    const stageFile = input.role === 'main' && stage && tools.includes('read') && !input.writePaths
      ? mainStageFile(input.extensionPaths[0], stage) : undefined;
    const builtinSkills = tools.includes('read')
      ? builtinRoleSkills(input.extensionPaths[0], input.role) : [];
    const customTools: ToolDefinition[] = reviewScope ? [{
        name: "review_task_scope", label: "确认开发范围",
        description: "仅对明确的开发需求整理范围和验收条件，供用户决定是否拟提案。普通咨询直接回答。",
        parameters: Type.Object({
          verification: Type.Optional(Type.Union([Type.Literal('web'), Type.Literal('non_application')])),
          title: Type.String({ minLength: 1, maxLength: 120 }), goal: Type.String({ minLength: 1, maxLength: 32000 }),
          criteria: Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { minItems: 1, maxItems: 30 }),
        }),
        execute: async (_callId, params) => {
          signal.throwIfAborted();
          reviewScope(params);
          return { content: [{ type: "text" as const, text: "已提交范围，等待用户确认。简短回复即可。" }], details: {} };
        },
      }] : askUser ? [{
        name: "ask_user", label: "向用户提问",
        description: "只在必须由用户澄清或作出决定才能继续时提问。收到答复后继续当前角色工作。",
        parameters: Type.Object({ question: Type.String({ minLength: 1, maxLength: 6000 }) }),
        execute: async (_callId, params) => {
          signal.throwIfAborted();
          if (typeof params !== "object" || params === null || !("question" in params) || typeof params.question !== "string") {
            throw new Error("请提供要向用户确认的问题");
          }
          const question = params.question.trim();
          if (!question || question.length > 6000) throw new Error("问题需要 1 到 6000 字符");
          const answer = await askUser(question);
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
        name: "read_scope", label: "读取任务范围", executionMode: "sequential",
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
        description: "说明原因，由服务对当前工作区执行受控归档、检查和验证。根据回执决定是否修复并重试。",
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
    if (input.writePaths) customTools.push(...scopedFileTools(cwd, input.writePaths, skillRoots, signal)
      .filter(tool => tools.includes(tool.name)));
    if (delegate) customTools.push({
      name: "delegate_worker", label: "分派工作", executionMode: "sequential",
      description: "单项传 name、单句 objective、assignment、thinkingLevel 和可选 skillIds。批量仅传 workItems，每项另填 id、dependencies、acceptanceCriteria、expectedArtifacts、ownedPaths。两种方式均后台执行，用 wait_workers 等待。单项和空 ownedPaths 独占工作树，非空路径按文件或目录调度，禁止写入 Git 元数据和 OpenSpec。skillIds 来自 read_scope.workerSkills。兼容 workers 格式的 writePaths 空数组为只读，默认等待，可另传 background。不能混用。",
      parameters: Type.Unsafe(delegationParameters),
      prepareArguments: prepareDelegation,
      execute: async (_callId, params) => {
        signal.throwIfAborted();
        const request = prepareDelegation(params);
        const team = "workers" in request
          ? await delegate(request.workers, request.background)
          : await delegate(request, true);
        return { content: [{ type: "text", text: JSON.stringify(team) }], details: {} };
      },
    });
    const submission = input.role === 'worker' ? new WorkerSubmission() : undefined;
    if (submission) {
      tools.push(submission.tool.name);
      customTools.push(submission.tool);
    }
    if (input.role === 'worker' && tools.includes('bash')) customTools.push(workerShellTool(cwd, signal));
    for (const tool of input.extraTools ?? []) {
      if (tools.includes(tool.name)) throw new Error('角色工具名称重复 ' + tool.name);
      tools.push(tool.name);
      customTools.push(tool);
    }
    const bindings = new Map(customTools.map(tool => [tool.name, tool]));
    const create = async () => {
      const active = { input, signal, tools: bindings };
      const { model: base, modelRuntime } = await createModelRuntime(input.model, signal, input.thinkingLevel);
      // Main 与 TaskLead 保留扩展思考强度映射，Worker 使用模型原生支持的档位。
      const model = input.role === 'worker' ? base : {
        ...base, thinkingLevelMap: { ...base.thinkingLevelMap, xhigh: 'xhigh', max: 'max' },
      };
      // Pi triggers strictly above window - reserve. Include the 80% boundary.
      const reserveTokens = Math.floor(model.contextWindow / 5) + 1;
      const settingsManager = SettingsManager.inMemory({
        cacheWarming: 'off',
        compaction: { enabled: true, reserveTokens, keepRecentTokens: Math.min(20_000, Math.floor(model.contextWindow / 4)) },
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
        extensionFactories: [{
          name: 'agent-devdesk-context', hidden: true, factory: pi => {
            pi.on('session_before_compact', ({ preparation }) => {
              // Large windows should not increase the SDK's summary generation budget.
              preparation.settings = { ...preparation.settings, reserveTokens: Math.min(16_384, reserveTokens) };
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

      const sessionManager = input.resumeSessionFile
        ? SessionManager.open(input.resumeSessionFile, input.sessionDir, cwd)
        : SessionManager.create(cwd, input.sessionDir);
      const file = sessionManager.getSessionFile();

      let pricing = input.model.pricing;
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
        const usage = meteredUsage(sessionManager.getSessionId(), entry, pricing);
        if (!usage) return;
        active.input.recordUsage(usage);
        if (!pricing) pendingUsage?.push(entry);
      }
      sessionManager.appendMessage = message => {
        const entryId = appendMessage(JSON.parse(JSON.stringify(message, (_key, value: unknown) =>
          typeof value === 'string' ? redact(value) : value)) as typeof message);
        if (message.role === 'assistant') recordUsage(sessionManager.getEntry(entryId));
        if (message.role === 'toolResult' && message.toolName === 'read_memory' && !message.isError) {
          try { active.input.memory?.read(entryId, message.toolCallId, message.details); }
          catch { console.warn('记忆读取记录未能保存'); }
        }
        return entryId;
      };
      const { session } = await createAgentSession({
        cwd, agentDir, model, modelRuntime, tools, resourceLoader, settingsManager, sessionManager,
        thinkingLevel: input.thinkingLevel ?? 'off',
        customTools: customTools.map(tool => ({
          ...tool,
          execute: (...args) => {
            active.signal.throwIfAborted();
            return active.tools.get(tool.name)!.execute(...args);
          },
        })),
      });
      attachMemoryObserver(session.agent, () => active.input.memory);
      submission?.bind(session);
      return { id: randomUUID(), session, sessionManager, file, resourceLoader, active, recordUsage };
    };
    const run = async (actor: LiveActor, reused: boolean) => {
      const { session, sessionManager, resourceLoader, recordUsage } = actor;
      Object.assign(actor.active, { input, signal, tools: bindings });
      if (actor.file) input.onSessionFile?.(actor.file);
      let aborting: Promise<void> | undefined;
      const abort = () => { aborting ??= session.abort(); };
      const unsubscribe = session.subscribe(observeEvents(emit, secret));
      signal.addEventListener('abort', abort, { once: true });
      try {
        signal.throwIfAborted();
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
        await session.prompt(await expandUserPrompt(input, resourceLoader.getPrompts().prompts), {
          images: input.images,
          expandPromptTemplates: false,
          preflightResult: () => signal.throwIfAborted(),
        });
        signal.throwIfAborted();
        const final = session.messages.findLast(message => message.role === 'assistant');
        if (final?.stopReason === 'error' || final?.stopReason === 'aborted') {
          throw new Error(final.errorMessage || '模型未能完成本轮执行');
        }
        if (final?.stopReason === 'length') throw new Error('模型输出达到长度限制，当前回复未完成');
        const report = submission?.result();
        if (report) return JSON.stringify({ status: report.status, summary: redact(report.summary) });
        const output = redact(messageText(final)).trim();
        if (!output) throw new Error('本轮运行没有返回可用的助手消息');
        return output;
      } finally {
        signal.removeEventListener('abort', abort);
        try {
          await aborting;
        } finally {
          unsubscribe();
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
        input.sessionDir, cwd, input.model, input.instructions, input.thinkingLevel, tools, writeRoot, input.sourceProject, stageFile,
        input.extensionPaths, agentsFiles, files.map(path => [path, statSync(path, { throwIfNoEntry: false })?.mtimeMs]),
        customTools.map(({ name, parameters, description }) => [name, parameters, description]),
      ])).digest('hex');
      return await input.runtime.use(input.role + '/' + dirname(input.sessionDir), input.resumeSessionFile, signature, create, run);
    }
    const actor = await create();
    try { return await run(actor, false); }
    finally { actor.session.dispose(); }
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(redact(error instanceof Error ? error.message : String(error)));
  }
}
