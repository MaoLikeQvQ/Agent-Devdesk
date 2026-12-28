import { sessionCommand } from '../workspace/session-policy.js'
import type { EditMode } from '@agent-devdesk/contracts/engine/session-edits.js'
import { assertSharedSnapshot, sharedAuthority, sharedSnapshot } from './shared-delivery.js'
import { availableResources } from '../resources/resources.js'
import type { AgentInput } from '../agent/agent.js'
import { AppError, BrowserStep, errorMessage, TaskInput, type Task } from '../domain/domain.js'
import type { Store } from '../storage/store.js'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { join } from 'node:path'
import { z } from 'zod'
import { Type } from 'typebox'
import { previewRuntime } from '../previews/runtime.js'
import { toolResult } from '../previews/tools.js'
import { inspectPreview, runBrowser } from '../verification/browser.js'
import { checkRecovery, projectTest, taskPreview, verificationPreflight } from './verification-command.js'
import { sharedDiagnostics } from './shared-diagnostics.js'
import { git } from '../workspace/commands.js'
import { checkTaskBranch, targetHead } from './delivery.js'
import { assertArchive, checklist, readProgress } from './proposals.js'
import { deliveryReport } from '../domain/delivery-report.js'
import type { DeliveryVersion, TaskTeam } from '@agent-devdesk/contracts'
import { registeredFile } from './delivery-materials.js'
import { evidenceReferences, freezeDelivery, renderReport, requiredChecks, reviewEvidence, validateDelivery, type RegisteredFile } from './review-evidence.js'

export function workerSkills(store: Store, projectId: string) {
  const profile = store.roles(projectId).find(role => role.id === 'worker')!
  const { skills } = availableResources(store, {
    projectId, target: 'worker', skills: store.resolveSkills(profile.skillIds, projectId),
  })
  return skills.map(({ id, name }) => ({ id, name }))
}

type Tools = NonNullable<AgentInput['leadTools']>
type Submission = Parameters<Tools['submitDelivery']>[0]
const browserAssertionKinds = new Set(['text', 'exactText', 'visible'])
const verificationInput = TaskInput.pick({ testCommand: true, previewCommand: true, browserSteps: true }).strict()

function verificationMissing(task: Pick<Task, 'testCommand' | 'previewCommand' | 'browserSteps' | 'verification'>) {
  return {
    testCommand: !task.testCommand?.trim(),
    previewCommand: task.verification !== 'non_application' && !task.previewCommand?.trim(),
    browserSteps: task.verification !== 'non_application' && !task.browserSteps?.some(step => browserAssertionKinds.has(step.kind)),
  }
}

// A receipt is issued only by a completed check in this turn. A model message,
// a previous turn's result or a failed recheck cannot publish a candidate.
export class LeadTurn implements Tools {
  private receipt?: { candidateSha: string; verificationId: string }
  private submission?: Submission
  private delivery?: DeliveryVersion
  private previewInstance?: string
  private failure?: string
  private readonly sourceFailures = new Map<'test' | 'browser', string>()

  private lastFailure() {
    return this.failure ?? [...this.sourceFailures.values()].at(-1)
  }
  private checking = false
  private attempts = 0
  private readonly failedInputs = new Map<string, string>()

  // Limit repeated failures within this turn. A new turn, changed inputs or
  // a corrected command must always allow a fresh check.
  private async sourceCheck<T extends { success: boolean; recovery?: ReturnType<typeof checkRecovery> }>(task: Task, kind: 'test' | 'browser', command: string,
    action: () => Promise<T>) {
    const issues = verificationPreflight(kind === 'test'
      ? { testCommand: command, verification: 'non_application' }
      : { previewCommand: task.previewCommand, browserSteps: task.browserSteps }, task.worktree!, this.signal)
    const key = task.workspaceMode === 'shared'
      ? JSON.stringify([command, issues, await sharedSnapshot(this.store, task, this.signal)]) : undefined
    if (key && this.failedInputs.get(kind) === key) {
      throw new Error('相同输入的检查已失败，请查看上次输出并先定位问题，修复后再试。环境在外部恢复后可从新一轮继续。')
    }
    const label = kind === 'test' ? '来源检查' : '预览检查'
    const remember = (recovery: ReturnType<typeof checkRecovery>) => {
      if (key) this.failedInputs.set(kind, key)
      this.sourceFailures.delete(kind)
      this.sourceFailures.set(kind, label + '未通过。' + (recovery?.nextStep ?? '请查看本轮检查输出。'))
    }
    try {
      for (const issue of issues) {
        if (issue.blocking) throw new AppError(409, issue.code, issue.message)
        this.store.event(task.id, 'check.preflight', issue.message)
      }
      const result = await action()
      if (result.success) {
        this.failedInputs.delete(kind)
        this.sourceFailures.delete(kind)
      } else remember(result.recovery)
      return result
    } catch (error) {
      this.signal.throwIfAborted()
      const recovery = error instanceof AppError ? checkRecovery(error.code) : undefined
      remember(recovery)
      const output = this.redact(errorMessage(error))
      this.store.event(task.id, kind === 'test' ? 'delivery.source_check' : 'delivery.browser_check',
        label + '未完成', { phase: 'source', success: false, exitCode: null, output, recovery }, 'taskLead')
      throw new Error(recovery ? recovery.nextStep + '\n' + output : output)
    }
  }

  constructor(private store: Store, private initial: Task, private signal: AbortSignal,
    private verify: (task: Task) => Promise<Task>, private redact: (text: string) => string,
    private options?: { data: string; editMode?: () => EditMode; assertIdle?: () => void;
      waitForWorkers?: () => Promise<TaskTeam> | undefined; prepare: (task: Task) => Promise<Task>; verify: (task: Task) => Promise<Task> }) {}

  private prepared?: string
  private materials = new Map<string, RegisteredFile>()

  private async assertVersion(task: Task, message: string) {
    if (task.workspaceMode === 'shared') return assertSharedSnapshot(this.store, task, this.signal)
    await checkTaskBranch(task, this.signal)
    assertArchive(task, this.store.proposal(task.id, task.revision))
    if (await git(task.worktree!, ['rev-parse', 'HEAD'], this.signal) !== task.candidateSha ||
        await git(task.worktree!, ['status', '--porcelain'], this.signal)) throw new Error(message)
  }

  private async candidate() {
    const task = this.current()
    if ((!task.archivePath && task.workspaceMode !== 'shared') || !task.candidateSha || task.candidateSha !== this.prepared || this.submission) throw new Error('请先准备本轮交付候选')
    await this.assertVersion(task, '工作区已变化，请重新准备候选')
    if (this.current().candidateSha !== task.candidateSha || this.prepared !== task.candidateSha) throw new Error('候选版本已变化')
    return task
  }

  private async waitForCheck(task: Task) {
    const mode = this.options?.editMode?.()
    const pending = this.options?.waitForWorkers?.()
    if (!pending) return
    this.store.event(task.id, 'delivery.waiting_workers', '等待分工结束后执行本次检查', {}, 'taskLead')
    const stopped = Promise.withResolvers<never>()
    const cancel = () => stopped.reject(this.signal.reason)
    this.signal.addEventListener('abort', cancel, { once: true })
    try {
      this.signal.throwIfAborted()
      const team = await Promise.race([pending, stopped.promise])
      const current = this.current()
      const binding = (value: Task) => JSON.stringify([value.baseSha, value.targetBranch, value.candidateSha,
        value.testCommand, value.previewCommand, value.browserSteps, value.status])
      if (binding(current) !== binding(task) || current.status !== 'implementing' || mode !== this.options?.editMode?.()) {
        throw new AppError(409, 'SCOPE_CHANGED', '等待期间任务、验收配置或权限已变化，请重新核对后发起检查')
      }
      const incomplete = team.workers.filter(worker => worker.status !== 'completed')
      if (incomplete.length) {
        throw new AppError(409, 'WORKER_INCOMPLETE', '分工未完成，请先核对分工结果：' + incomplete.map(worker => worker.id).join('、'))
      }
    } finally {
      this.signal.removeEventListener('abort', cancel)
    }
  }

  private async separate<T>(action: () => Promise<T>, waitForCheck = false) {
    const task = this.current()
    if (this.checking || this.submission) throw new Error('正在执行检查或已提交交付')
    this.checking = true
    try {
      if (waitForCheck && task.workspaceMode === 'shared') await this.waitForCheck(task)
      this.current()
      this.options?.assertIdle?.()
      return await action()
    } finally {
      this.checking = false
    }
  }

  tools(verifyOnly = false): ToolDefinition[] {
    const options = this.options
    if (!options) return []
    const runtime = previewRuntime(this.store, options.data)
    const key = 'tasks' + this.initial.id
    const check: ToolDefinition = {
      name: 'run_check', executionMode: 'sequential', label: '执行检查',
      description: verifyOnly ? '按用户配置复验现有候选。' : 'source 执行已配置的项目测试。candidate 对 prepare_delivery 的候选执行完整测试和浏览器验收并签发回执。',
      parameters: Type.Object({
        phase: Type.Optional(verifyOnly ? Type.Literal('candidate') : Type.Union([Type.Literal('source'), Type.Literal('candidate')])),
        reason: Type.Optional(Type.String({ maxLength: 1000 })),
      }, { additionalProperties: false }),
      execute: async (_, params) => {
        const { phase, reason } = params as { phase?: string; reason?: string }
        if (phase === 'source' || (!phase && !this.prepared && !verifyOnly)) {
          if (verifyOnly) throw new Error('复验不能执行来源检查')
          return this.separate(async () => {
            const task = this.current()
            if (!task.testCommand) throw new Error('请先配置测试命令')
            await checkTaskBranch(task, this.signal)
            this.receipt = undefined
            this.prepared = undefined
            this.materials.clear()
            const command = task.testCommand
            const result = await this.sourceCheck(task, 'test', command, async () => {
              const check = await projectTest(command, task.worktree!, this.signal,
                line => this.store.event(task.id, 'check.test_output', this.redact(line)))
              this.current()
              const details = { phase: 'source', revision: task.revision, success: check.code === 0,
                exitCode: check.code, recovery: check.code ? checkRecovery('TEST_FAILED') : undefined,
                output: this.redact(check.output).slice(-8000) }
              this.store.event(task.id, 'delivery.source_check', check.code ? '来源检查未通过' : '来源检查通过', details, 'taskLead')
              return details
            })
            return toolResult(result)
          }, true)
        }
        if (verifyOnly) this.prepared = this.current().candidateSha
        await this.candidate()
        return toolResult(await this.runDelivery(reason || '复验当前版本', options.verify))
      },
    }
    const tools: ToolDefinition[] = [check]
    const missing = verificationMissing(this.initial)
    if (Object.values(missing).some(Boolean)) tools.push({
      name: 'configure_verification', executionMode: 'sequential', label: '补齐验收配置',
      description: '先读取 read_scope、仓库说明及项目脚本，再按验收条件仅填写 read_scope.verificationMissing 中缺少的字段。网页任务用可启动隔离预览的命令和对应行为的浏览器断言，已有操作会保留。非应用任务只提供测试命令。保存后运行正式检查。',
      parameters: Type.Object({
        testCommand: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
        previewCommand: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
        browserSteps: Type.Optional(Type.Array(Type.Object({
          kind: Type.Union(BrowserStep.shape.kind.options.map(kind => Type.Literal(kind))),
          selector: Type.Optional(Type.String({ maxLength: 2000 })), value: Type.Optional(Type.String({ maxLength: 8000 })),
        }, { additionalProperties: false }), { minItems: 1, maxItems: 40 })),
      }, { additionalProperties: false }),
      execute: async (_, params) => this.separate(async () => {
        const task = this.current()
        const input = verificationInput.parse(params)
        const missing = verificationMissing(task)
        if (task.mergeSha || !Object.values(missing).some(Boolean)) throw new Error('当前版本的验收配置已完整')
        for (const field of Object.keys(missing) as (keyof typeof missing)[]) {
          if (!missing[field] && input[field] !== undefined) throw new Error('只可补齐缺失的验收配置：' + field)
        }
        if (task.workspaceMode === 'shared' && (input.testCommand || input.previewCommand)) {
          const mode = options.editMode?.() ?? 'ask'
          if (input.testCommand) sessionCommand(input.testCommand, mode)
          for (const command of [input.testCommand, input.previewCommand]) {
            if (command && /(?:^|[\s/;&|])git(?:\.exe)?\s/i.test(command) && !sessionCommand(command, 'full').git) {
              throw new Error('共享目录验收仅支持只读 Git 检查')
            }
          }
          if (input.previewCommand && mode !== 'full' &&
              input.previewCommand !== previewRuntime(this.store, options.data).status('projects' + task.projectId).mainCommand) {
            throw new Error('请按项目已授权的启动命令配置预览，或由用户填写任务验收配置')
          }
        }
        const browserSteps = input.browserSteps ? [...(task.browserSteps ?? []), ...input.browserSteps] : task.browserSteps
        if (input.browserSteps?.some(step => step.kind === 'goto'
          ? !!step.value && (!step.value.startsWith('/') || step.value.startsWith('//'))
          : !step.selector?.trim() || (step.kind === 'fill' && step.value === undefined) ||
            ((step.kind === 'text' || step.kind === 'exactText') && !step.value?.trim()))) {
          throw new Error('浏览器操作需要相对预览地址或有效的定位器与内容')
        }
        const config = verificationInput.parse({
          testCommand: input.testCommand ?? task.testCommand,
          previewCommand: input.previewCommand ?? task.previewCommand,
          browserSteps,
        })
        if (Object.values(verificationMissing({ ...config, verification: task.verification })).some(Boolean)) {
          throw new Error('请一次补齐当前验收类型需要的字段')
        }
        await checkTaskBranch(task, this.signal)
        this.current()
        this.store.update(task.id, { ...config, verificationId: undefined, mergeIntent: undefined }, 'TaskLead 已补齐验收配置')
        return toolResult({ configured: true })
      }),
    })
    if (verifyOnly) return tools
    tools.push({
      name: 'browser_check', executionMode: 'sequential', label: '试运行浏览器检查',
      description: '用任务已配置的预览命令检查当前源码，默认使用验收步骤。可提供其他同源操作，至少包含一个断言。不会签发正式回执。',
      parameters: Type.Object({
        steps: Type.Optional(Type.Array(Type.Object({
          kind: Type.Union(BrowserStep.shape.kind.options.map(kind => Type.Literal(kind))),
          selector: Type.Optional(Type.String()), value: Type.Optional(Type.String()),
        }), { minItems: 1, maxItems: 40 })),
      }, { additionalProperties: false }),
      execute: async (_, params) => this.separate(async () => {
        const task = this.current()
        const { steps = task.browserSteps } = z.object({ steps: z.array(BrowserStep).min(1).max(40).optional() }).parse(params)
        if (!task.previewCommand || !steps?.some(step => ['text', 'exactText', 'visible'].includes(step.kind))) {
          throw new Error('需要预览命令和至少一条浏览器断言')
        }
        await checkTaskBranch(task, this.signal)
        this.receipt = undefined
        return toolResult(await this.sourceCheck({ ...task, browserSteps: steps }, 'browser', JSON.stringify([task.previewCommand, steps]), async () => {
          const live = await taskPreview(this.store, task, task.worktree!, this.signal, this.redact)
          try {
            const result = await runBrowser({
              url: live.url, steps, artifactDir: join(options.data, 'evidence', task.id),
            }, this.signal, () => {})
            this.current()
            const details = { phase: 'source', success: result.success,
              recovery: result.success ? undefined : checkRecovery('BROWSER_FAILED'), output: this.redact(result.output).slice(-8000) }
            this.store.event(task.id, 'delivery.browser_check', result.success ? '页面试运行通过' : '页面试运行失败', details, 'taskLead')
            return details
          } finally { await live.close() }
        }))
      }, true),
    }, {
      name: 'update_plan_progress', executionMode: 'sequential', label: '更新执行清单',
      description: '只勾选已核实的 OpenSpec 流程记录，不修改业务文件和提案正文。使用 read_scope 返回的 checklist.index 数字序号，并说明完成依据。',
      parameters: Type.Object({
        completed: Type.Array(Type.Integer({ minimum: 1 }), { minItems: 1, maxItems: 200 }),
        evidence: Type.String({ minLength: 1, maxLength: 4000 }),
      }, { additionalProperties: false }),
      execute: async (_, params) => this.separate(async () => {
        const { completed, evidence } = params as { completed: number[]; evidence: string }
        if (!evidence.trim()) throw new Error('请提供完成依据')
        const task = this.current()
        await checkTaskBranch(task, this.signal)
        const items = checklist(this.current(), this.store.proposal(task.id, task.revision), completed)
        const progress = await readProgress(task, this.signal)
        this.current()
        this.store.update(task.id, { progress })
        this.store.event(task.id, 'delivery.progress', this.redact(evidence), { completed, progress }, 'taskLead')
        return toolResult({ progress, remaining: items.filter(item => !item.done) })
      }),
    }, {
      name: 'prepare_delivery', executionMode: 'sequential', label: '准备交付候选', description: this.initial.workspaceMode === 'shared' ? '核对计划并记录当前项目快照，随后调用 run_check 验收。' : '核对计划、归档并生成候选提交，不写入目标分支。随后调用 run_check。',
      parameters: Type.Object({}),
      execute: async () => this.separate(async () => {
        const task = this.current()
        this.receipt = undefined
        this.prepared = undefined
        this.materials.clear()
        try {
          const candidate = await options.prepare(task)
          this.current()
          this.prepared = candidate.candidateSha
          return toolResult({ candidateSha: candidate.candidateSha, archive: candidate.archivePath })
        } finally {
          if (!this.signal.aborted) this.store.update(task.id, { status: 'implementing' }, 'TaskLead 核对交付候选')
        }
      }),
    }, {
      name: 'start_preview', executionMode: 'sequential', label: '启动候选预览', description: '在候选的独立副本中执行用户已配置的预览命令。',
      parameters: Type.Object({}),
      execute: async () => this.separate(async () => {
        const task = await this.candidate()
        if (!task.previewCommand) throw new Error('请先配置预览命令')
        const valid = () => {
          const current = this.store.task(task.id)
          return current.revision === task.revision && current.goalVersion === task.goalVersion &&
            current.candidateSha === task.candidateSha && ['implementing', 'verifying', 'ready', 'delivered'].includes(current.status)
        }
        await runtime.stop(key)
        const live = await runtime.launch({ key, cwd: task.worktree!, command: task.previewCommand, sha: task.candidateSha, valid }, this.signal)
        this.previewInstance = live.instanceId
        return toolResult({ url: live.url, sha: live.sha, instanceId: live.instanceId })
      }),
    }, {
      name: 'inspect_preview', executionMode: 'sequential', label: '查看候选预览', description: '读取当前候选受管页面的可访问文本和控件，不替代正式验收。',
      parameters: Type.Object({}),
      execute: async () => this.separate(async () => {
        const task = await this.candidate()
        const live = runtime.status(key)
        if (!live.url || !live.instanceId || live.instanceId !== this.previewInstance || !task.candidateSha) throw new Error('请先启动当前版本预览')
        await runtime.assertVersion(key, live.instanceId, task.candidateSha, this.signal)
        const result = await inspectPreview(live.url, this.signal)
        await this.candidate()
        await runtime.assertVersion(key, live.instanceId, task.candidateSha, this.signal)
        return toolResult({ success: result.success, output: this.redact(result.output), sha: live.sha })
      }),
    }, {
      name: 'register_delivery_material', executionMode: 'sequential', label: '登记交付材料', description: '登记已跟踪的普通文件。默认使用候选，baseline=true 时登记基线，仅供对比的 before 引用。',
      parameters: Type.Object({
        path: Type.String({ minLength: 1, maxLength: 1000 }), baseline: Type.Optional(Type.Boolean()),
      }, { additionalProperties: false }),
      execute: async (_, params) => this.separate(async () => {
        const task = await this.candidate()
        const { path, baseline = false } = params as { path: string; baseline?: boolean }
        const codeSha = baseline ? task.baseSha : task.candidateSha
        if (!codeSha || (baseline && codeSha === task.candidateSha)) throw new Error('此任务缺少独立的基线版本')
        const { bytes: _, ...file } = await registeredFile(task, codeSha, path, this.signal)
        await this.candidate()
        const details = { ...file, baseline, candidateSha: task.candidateSha, revision: task.revision }
        const event = this.store.event(task.id, 'delivery.material', '登记交付材料 · ' + path, details, 'taskLead')
        const materialRef = String(event.seq)
        this.materials.set(codeSha + ':' + path, { materialRef, ...file, baseline })
        return toolResult({ ...details, materialId: materialRef, materialRef })
      }),
    })
    if (this.initial.workspaceMode === 'shared') {
      tools.push(...sharedDiagnostics(this.initial, this.signal, {
        editMode: () => options.editMode?.() ?? 'ask', redact: this.redact,
        assertIdle: () => {
          this.current()
          options.assertIdle?.()
          if (this.checking || this.submission) throw new Error('正在执行检查或已提交交付')
        },
        record: details => this.store.event(this.initial.id, 'delivery.diagnostic',
          details.success ? '定向检查通过' : '定向检查未通过', details, 'taskLead'),
      }))
      return tools.filter(tool => !['start_preview', 'inspect_preview', 'register_delivery_material'].includes(tool.name)
        && (tool.name !== 'browser_check' || this.initial.verification !== 'non_application'))
    }
    if (this.initial.verification === 'non_application') {
      return tools.filter(tool => !['browser_check', 'start_preview', 'inspect_preview'].includes(tool.name))
    }
    return tools
  }

  private current() {
    this.signal.throwIfAborted()
    const task = this.store.task(this.initial.id)
    if (task.workspaceMode !== this.initial.workspaceMode || task.goalVersion !== this.initial.goalVersion || task.revision !== this.initial.revision ||
        task.verification !== this.initial.verification || task.planHash !== this.initial.planHash || task.worktree !== this.initial.worktree ||
        !this.store.proposal(task.id, task.revision)?.approvedAt) {
      throw new AppError(409, 'SCOPE_CHANGED', '任务目标或已确认提案发生变化')
    }
    return task
  }

  private references(task: Task) {
    if (!this.receipt || task.candidateSha !== this.receipt.candidateSha ||
        task.verificationId !== this.receipt.verificationId) return []
    return evidenceReferences(this.store, task, this.materials.values(), this.options?.data, this.previewInstance)
  }

  async readScope() {
    const task = this.current()
    return {
      workspaceMode: task.workspaceMode, authorization: task.workspaceMode === 'shared' ? sharedAuthority : undefined,
      title: task.title, goal: task.goal, goalVersion: task.goalVersion ?? 1, revision: task.revision,
      changeId: task.changeId, archive: task.archivePath, progress: task.progress, team: task.team, plan: task.plan,
      checklist: !task.archivePath && task.changeId ? checklist(task, this.store.proposal(task.id, task.revision)) : undefined,
      workerSkills: workerSkills(this.store, task.projectId),
      completedWorkers: this.store.completedWorkers(task).map(({ id, title, runId, evidence, writePaths }) => ({
        id, title, runId, writePaths, evidence: evidence?.slice(0, 1500),
      })),
      candidateSha: task.candidateSha, receipt: this.receipt, submitted: !!this.submission,
      testCommand: task.testCommand, previewCommand: task.previewCommand, browserSteps: task.browserSteps,
      verificationMissing: verificationMissing(task),
      preflight: task.worktree ? verificationPreflight(task, task.worktree, this.signal) : undefined,
      lastFailure: this.lastFailure(), evidenceRefs: this.references(task),
      verification: task.verification ?? 'web',
      deliveryPolicy: task.deliveryPolicy ?? { approval: 'human', evidenceRequired: true },
    }
  }

  beforeDelegation() {
    const task = this.current()
    if (this.checking || this.submission) throw new Error('检查中或已提交交付，不能继续分派')
    this.receipt = undefined
    this.prepared = undefined
    this.materials.clear()
    return task
  }

  async runDelivery(reason: string, verify = this.verify) {
    if (!reason.trim()) throw new Error('请说明检查目的')
    return this.separate(() => this.deliver(reason, verify), true)
  }

  private formalKey(task: Task, snapshot: string) {
    const issues = verificationPreflight(task, task.worktree!, this.signal)
    return JSON.stringify([snapshot, task.testCommand, task.previewCommand, task.browserSteps, issues])
  }

  private async deliver(reason: string, verify: (task: Task) => Promise<Task>) {
    const task = this.current()
    if (task.workspaceMode === 'shared' && this.failedInputs.has('formal')) {
      const key = this.formalKey(task, await sharedSnapshot(this.store, task, this.signal))
      if (this.failedInputs.get('formal') === key) {
        throw new Error('相同输入的验收已失败，请先处理上次检查结果，修复后再验收。环境在外部恢复后可从新一轮继续。')
      }
    }
    if (++this.attempts > 6) throw new Error('本轮已执行六次正式检查，请报告剩余问题')
    this.receipt = undefined
    this.store.event(task.id, 'delivery.requested', this.redact(reason).slice(0, 1000), { attempt: this.attempts }, 'taskLead')
    try {
      if (Object.values(verificationMissing(task)).some(Boolean)) {
        throw new AppError(409, 'CHECKS_REQUIRED', '验收配置尚未齐全，请先读取 read_scope 并调用 configure_verification')
      }
      const verified = await verify(task)
      if (this.prepared !== verified.candidateSha) this.materials.clear()
      this.prepared = verified.candidateSha
      this.current()
      const evidence = this.redact(await reviewEvidence(this.store, verified, this.signal))
      this.receipt = { candidateSha: verified.candidateSha!, verificationId: verified.verificationId! }
      this.failure = undefined
      this.failedInputs.clear()
      this.sourceFailures.clear()
      return { ok: true, ...this.receipt, evidence, evidenceRefs: this.references(verified) }
    } catch (error) {
      const current = this.current()
      const failed = current.verificationId && current.verificationId !== task.verificationId
        ? this.store.checks(task.id).findLast(check => !check.success && check.sha === current.candidateSha &&
          check.verificationId === current.verificationId && check.revision === current.revision)
        : undefined
      if (failed && current.candidateSha && current.workspaceMode === 'shared') {
        this.failedInputs.set('formal', this.formalKey(current, current.candidateSha))
      }
      this.failure = this.redact(errorMessage(error)).slice(-2000)
      const recovery = error instanceof AppError ? checkRecovery(error.code) : undefined
      this.store.event(task.id, 'delivery.blocked', this.failure, { verificationId: current.verificationId, recovery }, 'taskLead')
      return { ok: false, error: this.failure, recovery, output: failed && this.redact(failed.output).slice(-8000), archive: current.archivePath }
    } finally {
      if (!this.signal.aborted) {
        this.current()
        this.store.update(task.id, { status: 'implementing' }, 'TaskLead 正在核对检查结果')
      }
    }
  }

  private async validate(input: Submission) {
    const task = this.current()
    this.options?.assertIdle?.()
    if (this.checking || !this.receipt || this.receipt.candidateSha !== input.candidateSha ||
        this.receipt.verificationId !== input.verificationId || task.candidateSha !== input.candidateSha ||
        task.verificationId !== input.verificationId) throw new Error('请使用本轮最新的成功检查回执')
    const checks = this.store.checks(task.id).filter(c => c.revision === task.revision && c.sha === input.candidateSha &&
      c.verificationId === input.verificationId)
    if (!requiredChecks(task).every(kind => checks.findLast(c => c.kind === kind)?.success)) throw new Error('缺少当前版本的成功检查')
    await this.assertVersion(task, '检查后工作区发生变化，请重新检查')
    this.signal.throwIfAborted()
    this.options?.assertIdle?.()
    const current = this.current()
    if (!this.receipt || this.receipt.verificationId !== input.verificationId ||
        current.candidateSha !== input.candidateSha || current.verificationId !== input.verificationId) throw new Error('检查回执已失效')
    return current
  }

  async submitDelivery(input: Submission) {
    if (this.submission) throw new Error('本轮交付已经提交')
    if (!input.summary.trim() || !Array.isArray(input.limitations)) throw new Error('请提供交付摘要和限制')
    const task = await this.validate(input)
    // Existing programmatic clients submit the original four fields. Pi tools
    // always validate the full report at the tool boundary before reaching here.
    if ('usage' in input || 'unverified' in input || 'evidence' in input) {
      const report = deliveryReport.parse(input)
      if (!this.options) throw new Error('缺少交付材料目录')
      this.delivery = await freezeDelivery(this.store, task, this.options.data, report, this.references(task), this.signal)
      this.submission = report
    } else {
      this.submission = { ...input, limitations: [...input.limitations] }
    }
    return { accepted: true, merged: false, message: task.workspaceMode === 'shared' ? '已接收共享目录验收报告，请结束本轮。改动保留在当前目录。' : '已接收交付报告，请结束本轮。服务将按任务授权策略处理合入。' }
  }

  async finish(): Promise<{ task: Task; report: string; delivery?: DeliveryVersion }> {
    if (!this.submission) throw new AppError(409, 'DELIVERY_PENDING', this.lastFailure() ?? 'TaskLead 尚未提交有效交付报告，请查看答复后继续')
    const task = await this.validate(this.submission)
    if (this.delivery && this.options) {
      await validateDelivery(this.store, task, this.options.data, this.delivery, this.references(task), this.signal)
      return { task, report: renderReport(this.delivery), delivery: this.delivery }
    }
    const { summary, limitations } = this.submission
    return { task, report: [summary, ...[...this.materials.values()].filter(file => !file.baseline).map(file => '交付材料 · ' + file.path),
      ...limitations.map(item => '限制或未验证项 · ' + item)].join('\n') }
  }
}

export function finishTools(store: Store, task: Task, signal: AbortSignal, previousVerificationId = task.verificationId) {
  let summary: string | undefined
  async function validate() {
    signal.throwIfAborted()
    const head = await targetHead(store, task, signal)
    const current = store.task(task.id)
    const checks = store.checks(task.id).filter(check => check.sha === task.mergeSha &&
      check.revision === task.revision && check.verificationId === task.verificationId)
    const verifying = task.deliveryPolicy && current.deliveryPolicy && current.status === 'verifying'
    if (!task.mergeSha || !task.verificationId || current.candidateSha !== task.mergeSha ||
        current.mergeSha !== task.mergeSha || current.verification !== task.verification || current.revision !== task.revision ||
        current.goalVersion !== task.goalVersion || (!verifying && current.status !== 'delivered') ||
        current.verificationId !== previousVerificationId ||
        !requiredChecks(task).every(kind => checks.findLast(check => check.kind === kind)?.success) ||
        current.targetBranch !== task.targetBranch || head !== task.mergeSha) throw new Error('正式合入版本或复验记录已变化')
  }
  const tools: ToolDefinition[] = [{
    name: 'finish_task', executionMode: 'sequential', label: '确认正式复验结果', description: '仅在已合入并完成独立复验后报告结果。不能授权、合入或修改代码。',
    parameters: Type.Object({ summary: Type.String({ minLength: 1, maxLength: 8000 }) }),
    async execute(_, params) {
      await validate()
      const text = (params as { summary: string }).summary.trim()
      if (!text || summary) throw new Error('请仅提交一次非空复验报告')
      summary = text
      return toolResult({ accepted: true, mergeSha: task.mergeSha, verificationId: task.verificationId })
    },
  }]
  return { tools, async result() {
    await validate()
    if (!summary) throw new Error('TaskLead 尚未提交正式复验报告')
    return summary
  } }
}
