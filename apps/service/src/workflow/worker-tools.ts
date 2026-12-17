import { z } from 'zod'
import type { WorkerResult } from '@agent-devdesk/contracts'
import type { AgentSession, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { Task } from '../domain/domain.js'
import type { WorkerPool } from './orchestration.js'
import { toolResult } from '../previews/tools.js'

export function workerControls(task: Task, pool: () => WorkerPool | undefined): ToolDefinition[] {
  return [{
    name: 'wait_workers', label: '等待分工完成', executionMode: 'sequential',
    description: '等待本轮所有 Worker 结束，读取每项分工的状态和实际证据。',
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute() {
      return toolResult(await pool()?.wait() ?? task.team ?? { workers: [] })
    },
  }, {
    name: 'cancel_work_item', label: '撤销分工', executionMode: 'sequential',
    description: '撤销进行中或排队的单项分工。请传入 read_scope 返回的分工标识和目标版本。已写文件会保留。',
    parameters: Type.Object({ assignmentId: Type.String(), goalRevision: Type.Integer({ minimum: 1 }) },
      { additionalProperties: false }),
    async execute(_, params) {
      const { assignmentId, goalRevision } = params as { assignmentId: string; goalRevision: number }
      const current = pool()
      const item = current?.team.workers.find(worker => worker.assignmentId === assignmentId)
      if (!current || !item || goalRevision !== (task.goalVersion ?? 1) || item.goalRevision !== goalRevision) {
        throw new Error('分工或目标版本已变化，请刷新范围')
      }
      current.cancel(item.id, current.team.round)
      return toolResult({ assignmentId, goalRevision, requested: true })
    },
  }]
}

const resultSchema = z.strictObject({
  status: z.enum(['completed', 'blocked', 'failed']),
  summary: z.string().trim().min(1),
})
export const workerResultParameters = z.toJSONSchema(resultSchema)
const submit = 'submit_work_item_result'

function validated(value: unknown): WorkerResult {
  const parsed = resultSchema.safeParse(value)
  if (!parsed.success) throw new Error('分工结果只能包含 status（completed、blocked 或 failed）和非空文本 summary')
  return parsed.data
}

// Legacy packs sent either a plain summary or one JSON report, sometimes fenced.
export function workerResult(output: string): WorkerResult {
  const text = output.trim()
  if (!text) throw new Error('分工没有返回结果')
  const body = text.replace(/^(?:JSON final report:|Done\. Final structured result\.)\s*\n/, '').trim()
  const fenced = /^`{3}(?:json)?\s*\n([\s\S]*)\n`{3}$/i.exec(body)
  const candidate = (fenced?.[1] ?? body).trim()
  if (!candidate.startsWith('{')) return { status: 'completed', summary: text }
  let report: unknown
  try { report = JSON.parse(candidate) } catch { throw new Error('分工结果 JSON 不完整') }
  return validated(report)
}

// One submission per Worker session. Only a successful, isolated tool receipt
// may terminate the loop. The pool still checks cancellation before settlement.
export class WorkerSubmission {
  private attempted = false
  private expected?: { id: string; result: WorkerResult }
  private accepted?: WorkerResult
  private closed = false

  readonly tool: ToolDefinition = {
    name: submit, label: '提交分工结果', executionMode: 'sequential',
    description: '单独提交本次分工状态和实际证据。完成用 completed，受阻用 blocked，失败用 failed。受理后结束运行。',
    parameters: Type.Unsafe(workerResultParameters),
    prepareArguments: validated,
    execute: async (id, params, signal) => {
      signal?.throwIfAborted()
      const report = validated(params)
      if (!this.expected || this.expected.id !== id || this.expected.result.status !== report.status ||
          this.expected.result.summary !== report.summary || this.accepted) {
        throw new Error('请单独调用一次 submit_work_item_result 提交当前分工的完整结果')
      }
      this.accepted = report
      return toolResult({ accepted: true })
    },
  }

  bind(session: AgentSession) {
    session.subscribe(event => {
      if (event.type !== 'message_end' || event.message.role !== 'assistant') return
      this.expected = undefined
      const calls = event.message.content.filter(part => part.type === 'toolCall')
      if (!calls.some(call => call.name === submit)) return
      this.attempted = true
      if (calls.length !== 1 || event.message.stopReason !== 'toolUse') return
      const parsed = resultSchema.safeParse(calls[0].arguments)
      if (parsed.success) this.expected = { id: calls[0].id, result: parsed.data }
    })
    const finish = session.agent.finishTurn
    session.agent.finishTurn = async (turn, signal) => {
      const decision = await finish?.(turn, signal)
      const [receipt] = turn.toolResults
      if (!this.accepted) return decision || undefined
      if (turn.toolResults.length !== 1 || receipt?.toolName !== submit ||
          receipt.toolCallId !== this.expected?.id || receipt.isError) {
        this.accepted = undefined
        return decision || undefined
      }
      this.closed = true
      session.settingsManager.applyOverrides({ compaction: { enabled: false } })
      session.clearQueue()
      return { action: 'end' }
    }
    const runner = session.extensionRunner
    const emit = runner.emitBoundary.bind(runner)
    runner.emitBoundary = async (event, context) => {
      const result = await emit(event, context)
      if (!this.closed || event.type !== 'agent_before_settle') return result
      session.clearQueue()
      return { ...result, continue: false }
    }
    const stream = session.agent.streamFunction
    session.agent.streamFunction = (...args) => {
      if (this.closed) {
        this.accepted = undefined
        throw new Error('分工已结束，不能继续生成')
      }
      return stream(...args)
    }
  }

  result() {
    if (!this.attempted) return undefined
    if (!this.closed || !this.accepted) throw new Error('分工结果未取得有效的提交回执')
    return this.accepted
  }
}
