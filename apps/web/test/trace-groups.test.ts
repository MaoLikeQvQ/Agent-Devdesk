import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ToolTrace } from '@agent-devdesk/contracts/engine/trace.js'
import { fileToolTarget, summarizeTools, traceGroups } from '../src/features/session/trace-groups'

test('group by start order, separate compactions and stop unfinished calls after a reply ends', () => {
  const first = { id: 'a', kind: 'tool', name: 'bash', status: 'running' } as const
  const second = { ...first, id: 'b' }
  const compress = { kind: 'compaction', id: 'c', reason: 'threshold', status: 'running' } as const
  const third = { ...first, id: 'd' }
  const entries = [first, second, { ...second, status: 'failed' as const }, { ...first, status: 'completed' as const }, compress, third]
  assert.deepEqual(traceGroups(entries, false), [
    { kind: 'tools', id: 'a', items: [{ ...first, status: 'completed' }, { ...second, status: 'failed' }] },
    { ...compress, status: 'cancelled' },
    { kind: 'tools', id: 'd', items: [{ ...third, status: 'cancelled' }] },
  ])
  assert.deepEqual(traceGroups(entries, true)[1], compress)
})

function tools(...names: string[]): ToolTrace[] {
  return names.map((name, i) => ({ id: String(i), kind: 'tool', name, status: 'completed' }))
}

test('file previews preserve public fields and distinguish a real default from hidden or older values', () => {
  const [read, grep, find, ls] = tools('read', 'grep', 'find', 'ls')
  assert.equal(fileToolTarget({ ...read, path: 'src/file.ts' }), 'src/file.ts')
  assert.equal(fileToolTarget({ ...read, path: 'test/file.ts' }), 'test/file.ts')
  assert.equal(fileToolTarget({ ...ls, scope: 'default', path: '.' }), '默认范围 项目根目录')
  assert.equal(fileToolTarget({ ...ls, scope: 'explicit', path: '.' }), '目录 项目根目录')
  assert.equal(fileToolTarget({ ...grep, scope: 'explicit', path: 'src', hiddenFields: ['pattern'], glob: '*.ts' }),
    '搜索词 参数已隐藏 · 范围 src · 筛选 *.ts')
  assert.equal(fileToolTarget({ ...find, scope: 'explicit', pattern: '*.ts', hiddenFields: ['path'] }), '匹配 “*.ts” · 范围 参数已隐藏')
  assert.equal(fileToolTarget({ ...grep, path: '.' }), '范围 项目根目录')
  assert.equal(fileToolTarget(read), '未记录详情')
})

test('a passage of alternating commands, reads and searches folds into one ordered activity', () => {
  const entries = tools('bash', 'bash', 'bash', 'bash', 'read', 'read', 'read', 'run_check', 'grep',
    'bash', 'grep', 'read', 'read', 'find', 'bash', 'bash', 'read', 'read', 'read')
  const groups = traceGroups([...entries.map(item => ({ ...item, status: 'running' as const })), ...entries.toReversed()], true)
  assert.deepEqual(groups, [{ kind: 'tools', id: '0', items: entries }])
  assert.equal(summarizeTools(entries).title, '执行了 8 条命令 · 读取文件 8 次 · 搜索 3 次')
})

test('a skill, handoff or collaboration keeps its position between adjacent activities', () => {
  const entries = tools('read', 'ls', 'read', 'bash', 'browser', 'grep', 'spawn_agent', 'bash', 'ask_user', 'ls')
  entries[2].skill = 'ui'
  entries[4].browserAction = 'handoff'
  assert.deepEqual(traceGroups(entries, true).map(group => group.id), ['0', '2', '3', '4', '5', '6', '7', '8', '9'])
})

test('edits count distinct known files and never claim a failed or hidden edit as a known file', () => {
  const entries = tools('bash', 'edit', 'write', 'edit')
  entries[1].path = entries[2].path = 'index.ts'
  entries[3].path = 'demo.ts'
  assert.equal(summarizeTools(entries).title, '编辑了 2 个文件 · 执行了 1 条命令')
  delete entries[3].path
  assert.equal(summarizeTools(entries).title, '编辑文件 3 次 · 执行了 1 条命令')
  entries[3].path = 'demo.ts'
  entries[3].status = 'failed'
  assert.equal(summarizeTools(entries).title, '编辑文件 3 次 · 执行了 1 条命令')
})

test('the summary retains simultaneous failure, interruption and activity across tool types', () => {
  const entries = tools('bash', 'read', 'run_check')
  entries[0].exitCode = 1
  entries[1].status = 'cancelled'
  entries[2].status = 'running'
  const summary = summarizeTools(entries)
  assert.equal(summary.outcome, '1 项失败，1 项中断')
  assert.equal(summary.failed, true)
  assert.equal(summary.cancelled, true)
  assert.equal(summary.running, true)
  assert.equal(summarizeTools([entries[0], entries[2]]).title, '正在执行 2 条命令')
})

test('command groups count failed and interrupted commands separately', () => {
  const entries = tools('bash', 'bash', 'run_check', 'run_check', 'run_check')
  assert.equal(summarizeTools(entries).outcome, '')
  entries[0].exitCode = 1
  entries[1].status = 'failed'
  entries[4].status = 'cancelled'
  assert.equal(summarizeTools(entries).outcome, '2 条失败，1 条中断')
})
