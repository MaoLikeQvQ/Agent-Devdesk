import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { run } from '../workspace/commands.js'

// Worker commands share the task checkout. Path ownership is a scheduling
// contract for trusted commands, not an OS sandbox.
export function workerShellTool(cwd: string, signal: AbortSignal): ToolDefinition {
  return {
    name: 'bash', label: '执行工作区命令',
    description: '在当前任务工作区运行命令和测试。与其他 Worker 共享文件，所有输出须限制在分配路径内。不得操作 Git 提交或合入。',
    parameters: Type.Object({
      command: Type.String({ minLength: 1, maxLength: 16000 }),
      timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: 600 })),
    }, { additionalProperties: false }),
    execute: async (_, params, child) => {
      const { command, timeout = 120 } = params as { command: string; timeout?: number }
      const names = ['HOME', 'USER', 'PATH', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'SHELL', 'USERPROFILE', 'SystemRoot']
      const details = await run('bash', ['--noprofile', '--norc', '-c', command], {
        cwd, signal: child ? AbortSignal.any([signal, child]) : signal,
        timeout: timeout * 1000, outputLimit: 32000, replaceEnv: true, cleanupGroup: true,
        env: { ...Object.fromEntries(names.map(name => [name, process.env[name]])), CI: '1' },
      })
      return { content: [{ type: 'text', text: JSON.stringify(details) }], details }
    },
  }
}
