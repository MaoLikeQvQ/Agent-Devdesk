import assert from 'node:assert/strict'
import { test } from 'node:test'
import { previewFragment } from '../src/features/runtime/prototype/navigation'
import { newSessionProjectId, selectedSidebarRow, sidebarSessions } from '../src/features/workbench/session-navigation'
import { useUi } from '../src/features/workbench/workbench-state'
import { readProjectTabs, restoredView, saveLayout, saveProjectTabs } from '../src/features/runtime/views/navigation'

test('preview links carry short navigation IDs only and support clearing the selection', () => {
  const view = { screen: '用户列表', item: 'row_1' }
  assert.equal(previewFragment(view), '#' + encodeURIComponent(JSON.stringify(view)))
  assert.equal(previewFragment({}), '')
  for (const invalid of [null, [], { page: '../index' }, { id: 'a'.repeat(81) }, { data: {} },
    { 'a b': 'c' }, Object.fromEntries(Array.from({ length: 9 }, (_, i) => ['k' + i, 'x']))]) {
    assert.equal(previewFragment(invalid), undefined)
  }
})

test('new sessions follow the visible workspace, not a retained project selection', () => {
  const sessions = [{ id: 'local', projectId: 'p' }, { id: 'free', projectId: null }]
  assert.equal(newSessionProjectId('workspace', null, null, sessions), null)
  assert.equal(newSessionProjectId('workspace', 'p', null, sessions), 'p')
  assert.equal(newSessionProjectId('workspace', 'old', 'local', sessions), 'p')
  assert.equal(newSessionProjectId('workspace', 'old', 'free', sessions), null)
  assert.equal(newSessionProjectId('workspace', 'old', 'missing', sessions), null)
  assert.equal(newSessionProjectId('workspace', 'old', 'local', sessions, 'engine-workspace'), 'engine-workspace')
  for (const view of ['skills', 'knowledge', 'requestLogs', 'settings']) {
    assert.equal(newSessionProjectId(view, 'old', 'local', sessions, 'engine-workspace'), null)
  }
})

test('only the visible project session takes precedence over the matching recent instance', () => {
  const local = { id: 'same', projectId: 'p' }
  const active = { ...local, engineProjectId: 'engine' }
  const others = [local, { ...active, projectId: 'other' }, { ...active, engineProjectId: 'other' }]
  const recent = [...others, active]
  const groups = [{ project: { id: 'p' }, items: recent }]
  assert.deepEqual(selectedSidebarRow(active, groups, () => true, recent), { row: active, recent: false })
  assert.deepEqual(selectedSidebarRow(local, groups, () => true, recent), { row: local, recent: false })
  for (const visible of [[], [{ project: { id: 'p' }, items: others }]]) {
    assert.deepEqual(selectedSidebarRow(active, visible, () => true, recent), { row: active, recent: true })
  }
  assert.deepEqual(selectedSidebarRow(active, groups, () => false, recent), { row: active, recent: true })
  assert.equal(selectedSidebarRow(active, groups, () => false, others)?.row, undefined)
})

test('project and recent search inputs exclude task records even after feedback', () => {
  const main = { id: 'main', name: '同名', projectId: 'p', target: 'main' as const, taskId: null, createdAt: '', updatedAt: '' }
  const task = { ...main, id: 'lead', target: 'task' as const, taskId: 't' }
  const git = { id: 'git', name: '同名', target: 'main' as const, projectId: 'p', engineProjectId: 'engine', lastMessageAt: '' }
  const sessions = [task, main, { ...main, id: 'draft' }, { ...task, id: 'orphan' }, { ...main, archived: true, id: 'old' }]
  const { recent, remaining } = sidebarSessions(sessions, [
    { id: 'lead', lastMessageAt: '3' }, { ...git, id: 'git-task', target: 'task' }, git,
    { id: 'main', lastMessageAt: '2' }, { id: 'old', lastMessageAt: '1' },
  ])
  assert.deepEqual(recent, [git, main])
  assert.deepEqual([...remaining.keys()], ['draft'])
  assert.equal(sessions.length, 5)
})

test('opening task details keeps Main; explicit execution records also work without an origin', t => {
  const ui = useUi.getState()
  t.after(() => useUi.setState(ui, true))
  ui.selectSession('main', 'p')
  ui.openTask('t', 'execution')
  assert.equal(useUi.getState().sessionId, 'main')
  ui.selectProject(null)
  ui.openTaskRecord('orphan', 'p')
  assert.equal(useUi.getState().taskRecordId, 'orphan')
  assert.equal(useUi.getState().sessionId, null)
  ui.selectSession('main', 'p')
  assert.equal(useUi.getState().taskRecordId, undefined)
})

test('restored project tabs preserve order and never reopen archived conversations', t => {
  const values = new Map<string, string>()
  const old = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key), setItem: (key: string, value: string) => values.set(key, value),
  } })
  t.after(() => old ? Object.defineProperty(globalThis, 'sessionStorage', old) : Reflect.deleteProperty(globalThis, 'sessionStorage'))
  saveProjectTabs(['b', 'a', 'b'])
  assert.deepEqual(readProjectTabs(), ['b', 'a'])
  saveLayout('a', { chat: 'c', panel: 'files', paired: true, showChat: true })
  assert.deepEqual(restoredView('a', [{ id: 'c', target: 'main', archived: true }]), { page: 'files' })
  assert.deepEqual(restoredView('a', [{ id: 'c', target: 'main' }]), { page: 'chat', id: 'c' })
  assert.deepEqual(restoredView('a', [{ id: 'c', target: 'task' }, { id: 'main', target: 'main' }]), { page: 'board' })
  assert.deepEqual(restoredView('b', []), { page: 'board' })
  for (const key of values.keys()) values.set(key, '{')
  assert.deepEqual(readProjectTabs(), [])
  assert.deepEqual(restoredView('a', []), { page: 'board' })
})

test('a live project shares the sidebar without mixing drafts, archived sessions or IDs from other projects', () => {
  const origin = { projectId: 'p', engineProjectId: 'engine' }
  const first = { ...origin, id: 'same', name: '原名', target: 'main' as const, lastMessageAt: '3' }
  const other = { ...first, projectId: 'other', engineProjectId: 'second' }
  const { recent, projectDrafts } = sidebarSessions([], [first, other, { ...first, id: 'archived' }], {
    ...origin, sessions: [
      { ...first, name: '新标题' }, { ...first, id: 'archived', archived: true },
      { ...first, id: 'draft' }, { ...first, id: 'task', target: 'task' },
    ],
  })
  assert.deepEqual(recent, [{ ...origin, id: 'same', name: '新标题' }, other])
  assert.deepEqual([...projectDrafts.keys()], ['draft'])
})
