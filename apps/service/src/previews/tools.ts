import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { Store } from '../storage/store.js'
import { previewRuntime } from './runtime.js'

export function toolResult(details: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(details) }], details }
}

export function mainPreviewTools(store: Store, data: string, projectId: string, signal: AbortSignal,
  fullAccess?: () => AbortSignal | undefined): ToolDefinition[] {
  const runtime = previewRuntime(store, data)
  const key = 'projects' + projectId
  function authorized(requested?: string) {
    signal.throwIfAborted()
    const cwd = store.project(projectId).path
    const { command, mainCommand, state, url } = runtime.status(key)
    const turn = fullAccess?.()
    if (turn) {
      turn.throwIfAborted()
      // A session grant never modifies the project-wide command allowlist.
      return { cwd, command: requested ?? command ?? mainCommand, state, url, signal: AbortSignal.any([turn, signal]) }
    }
    if (requested && requested !== mainCommand) throw new Error('当前会话未授权此启动命令')
    if (!mainCommand) throw new Error('请用户在运行项目面板授权启动命令')
    if (command && command !== mainCommand && state !== 'failed') throw new Error('当前服务使用其他命令，请用户先停止该服务')
    return { cwd, command: mainCommand, state, url, signal }
  }
  return [{
    name: 'start_project', executionMode: 'sequential', label: '启动项目', description: '按用户请求启动项目。完全访问时可直接传入 command，其他模式使用运行面板已授权的命令。明确重启时传 restart=true。',
    parameters: Type.Object({ restart: Type.Optional(Type.Boolean()), command: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })) }, { additionalProperties: false }),
    async execute(_, params, toolSignal) {
      const { restart, command: requested } = params as { restart?: boolean; command?: string }
      if (requested !== undefined && (typeof requested !== 'string' || !requested.trim() || requested.length > 2048 || requested.includes('\0')))
        throw new Error('启动命令格式无效')
      const { command, cwd, state, url, signal: access } = authorized(requested)
      const active = toolSignal ? AbortSignal.any([access, toolSignal]) : access
      active.throwIfAborted()
      if (state === 'running' && !restart) return toolResult({ state, url })
      if (!command) throw new Error('请根据项目配置传入启动命令 command')
      if (restart) {
        await runtime.stop(key)
        active.throwIfAborted()
        const current = authorized(command)
        if (current.command !== command || current.cwd !== cwd) throw new Error('运行授权已变化')
      }
      const live = await runtime.launch({ key, cwd, command }, active)
      return toolResult({ state: live.state, url: live.url })
    },
  }, {
    name: 'stop_project', executionMode: 'sequential', label: '停止项目', description: '仅按用户明确要求停止当前项目已授权的受管服务。',
    parameters: Type.Object({}),
    async execute() {
      authorized()
      await runtime.stop(key)
      return toolResult({ state: runtime.status(key).state })
    },
  }, {
    name: 'inspect_project', executionMode: 'sequential', label: '查看项目运行状态', description: '查看受管项目运行状态、地址与实时 HTTP 响应状态。',
    parameters: Type.Object({}),
    async execute() {
      const { state, url, signal: access } = authorized()
      if (!url) return toolResult({ state })
      const response = await fetch(url, { signal: AbortSignal.any([access, AbortSignal.timeout(5000)]), redirect: 'manual' })
      await response.body?.cancel()
      if (authorized().url !== url) throw new Error('项目运行实例已变化')
      return toolResult({ state, url, httpStatus: response.status })
    },
  }]
}
