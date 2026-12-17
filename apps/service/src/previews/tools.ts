import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { Store } from '../storage/store.js'
import { previewRuntime } from './runtime.js'

export function toolResult(details: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(details) }], details }
}

export function mainPreviewTools(store: Store, data: string, projectId: string, signal: AbortSignal): ToolDefinition[] {
  const runtime = previewRuntime(store, data)
  const key = 'projects' + projectId
  function authorized() {
    signal.throwIfAborted()
    const cwd = store.project(projectId).path
    const { command, mainCommand, state, url } = runtime.status(key)
    if (!mainCommand) throw new Error('请用户在运行项目面板授权启动命令')
    if (command && command !== mainCommand && state !== 'failed') throw new Error('当前服务使用其他命令，请用户先停止该服务')
    return { cwd, command: mainCommand, state, url }
  }
  return [{
    name: 'start_project', executionMode: 'sequential', label: '启动项目', description: '按用户请求启动已授权命令。明确重启时传 restart=true，不创建任务。',
    parameters: Type.Object({ restart: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
    async execute(_, params) {
      const { command, cwd, state, url } = authorized()
      const restart = (params as { restart?: boolean }).restart
      if (state === 'running' && !restart) return toolResult({ state, url })
      if (restart) {
        await runtime.stop(key)
        const current = authorized()
        if (current.command !== command || current.cwd !== cwd) throw new Error('运行授权已变化')
      }
      const live = await runtime.launch({ key, cwd, command }, signal)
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
      const { state, url } = authorized()
      if (!url) return toolResult({ state })
      const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), redirect: 'manual' })
      await response.body?.cancel()
      if (authorized().url !== url) throw new Error('项目运行实例已变化')
      return toolResult({ state, url, httpStatus: response.status })
    },
  }]
}
