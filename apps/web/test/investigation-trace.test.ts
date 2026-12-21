import assert from 'node:assert/strict'
import { test } from 'node:test'
import { traceCopy } from '../src/features/session/trace-zh-CN'
import { toolLabel } from '../src/shared/i18n/zh-CN'

test('investigation traces distinguish tool completion from child progress', () => {
  const counts = { running: 1, completed: 1, cancelled: 0, failed: 1, tokens: 12450 }
  assert.equal(traceCopy.investigationProgress(counts), '1 项进行中 · 1 项已完成 · 1 项失败 · 12,450 tokens')
  assert.equal(traceCopy.investigationProgress({ running: 0, completed: 0, cancelled: 0, failed: 0, tokens: 0 }), '本轮暂无调查')
  assert.equal(traceCopy.repeated(toolLabel.spawn_agent, 3), '发起只读调查 3 次')
})
