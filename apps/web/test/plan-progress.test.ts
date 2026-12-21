import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BoardTask, MainDetail } from '@agent-devdesk/contracts'
import { conversationRows, planProgressByMessage } from '../src/features/session/plan-progress'

function task(id: string, patch: Partial<BoardTask> = {}): BoardTask {
  return {
    id, originMainSessionId: 'main', projectId: 'project', title: id, goal: '', status: 'implementing',
    revision: 1, createdAt: '', updatedAt: '', ...patch,
  }
}

function discussion(...ids: string[]): MainDetail {
  return {
    session: {
      id: 'main', target: 'main', taskId: null, projectId: 'project', name: '讨论', createdAt: '', updatedAt: '',
    },
    messages: ids.map((id, index) => ({
      id: 'message-' + index, taskId: id, sessionId: 'main', role: 'system', createdAt: '', text: '通知',
    })),
  }
}

test('one card per plan follows first notification order across updates, including the integration task', () => {
  const plan = { id: 'p', key: 'ui', dependsOn: [], integration: false, waiting: false, title: '工作台' }
  const first = task('ui', { plan })
  const second = task('api', { plan: { ...plan, key: 'api' } })
  const integration = task('integration', { plan: { ...plan, key: 'integration', integration: true } })
  const standalone = task('p')
  const detail = discussion('ui', 'api', 'integration', 'api', 'p', 'ui', 'p')
  const initial = planProgressByMessage(detail, [standalone, integration, second, first])
  assert.deepEqual([...initial], [['message-0', [first, second, integration]], ['message-4', [standalone]]])
  const failed = { ...second, status: 'failed' as const, error: '验收未通过' }
  const refreshed = planProgressByMessage(detail, [failed, first, integration, standalone])
  assert.deepEqual([...refreshed], [['message-0', [first, failed, integration]], ['message-4', [standalone]]])
})

test('only a current Main session can bind its own project tasks with matching notices', () => {
  const detail = discussion('foreign', 'other', 'unbound', 'stale')
  detail.messages[3].sessionId = 'different'
  const tasks = [
    task('foreign', { projectId: 'different' }),
    task('other', { originMainSessionId: 'other' }),
    task('unbound', { originMainSessionId: undefined }),
    task('stale'),
    task('no-notice'),
  ]
  assert.equal(planProgressByMessage(detail, tasks).size, 0)
  const ungrouped = discussion('foreign')
  ungrouped.session = { ...ungrouped.session, target: 'main', taskId: null, projectId: null }
  assert.equal(planProgressByMessage(ungrouped, [task('foreign')]).size, 0)
})

test('old notices cannot expose deleted tasks and bind again on restoration without parsing text', () => {
  const detail = discussion('item', 'item')
  const visible = task('item', { status: 'delivered' })
  const original = structuredClone(detail)
  assert.equal(planProgressByMessage(detail, []).size, 0)
  assert.deepEqual([...planProgressByMessage(detail, [visible])], [['message-0', [visible]]])
  assert.deepEqual(detail, original)
})

test('consecutive status notices fold without moving questions, user messages or later updates', () => {
  const detail = discussion('one', 'one', 'one', 'one', 'two', 'two', 'one')
  detail.messages[2].text = '需要答复\n请选择分支'
  detail.messages[5].role = 'user'
  const rows = conversationRows(detail, [task('one'), task('two')])
  assert.deepEqual(rows.map(row => row.message.id), [0, 2, 3, 4, 5, 6].map(i => 'message-' + i))
  assert.deepEqual(rows[0].notices, detail.messages.slice(0, 2))
  assert.deepEqual(rows[3].notices, [detail.messages[4]])
  assert.deepEqual(conversationRows(detail, []).map(row => row.message), detail.messages)
})
