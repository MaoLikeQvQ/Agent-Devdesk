import assert from 'node:assert/strict'
import test from 'node:test'
import type { Snapshot } from '@agent-devdesk/contracts'
import type { Snapshot as EngineSnapshot } from '@agent-devdesk/contracts/engine/contracts.js'
import { homeItems, homeProjects, homeViewAvailable, type HomeItem, type HomeRuntime } from '../src/features/workbench/home-items'

const identity = { projectId: 'p', engineProjectId: 'git', runtimeId: 'live' }
const old = '2026-01-01T00:00:00Z'
const now = '2026-02-01T00:00:00Z'
const titles = (items: HomeItem[]) => items.map(item => item.title)
const base = { projects: [{ id: 'p', name: 'Project' }], tasks: [], sessions: [] }
const chat = (id: string) => ({ id, name: id, projectId: 'p', target: 'main' as const, updatedAt: now })

test('legacy board excludes passive waits, preserves blockers and routes to the actionable tab', () => {
  const task = (status: string, id = status) => ({ id, title: id, status, projectId: 'p', updatedAt: old })
  const waiting = { ...task('review', 'waiting'), plan: { waiting: true } }
  const snapshot = { ...base, awaitingAnswerTaskIds: ['question'], tasks: [
    task('draft'), waiting, { ...task('ready', 'integration'), plan: { integration: false } },
    { ...waiting, id: 'blocked', title: 'blocked', planBlockers: [{}] }, task('review'), task('ready'),
    task('failed'), task('interrupted'), { ...task('implementing', 'question'), updatedAt: now },
    task('verifying'), task('delivered'), { ...task('failed'), projectId: 'removed' },
  ] } as unknown as Snapshot
  const groups = homeItems(snapshot, null, [])
  assert.deepEqual(titles(groups.attention), ['question', 'blocked', 'review', 'ready', 'failed', 'interrupted'])
  assert.deepEqual(groups.attention[0].target, { kind: 'task', id: 'question', tab: 'execution' })
  assert.deepEqual(groups.attention[3].target, { kind: 'task', id: 'ready', tab: 'acceptance' })
  assert.deepEqual(groups.running.map(i => i.target), [{ kind: 'task', id: 'verifying', tab: 'execution' }])
  assert.deepEqual(groups.done.map(i => i.target), [{ kind: 'task', id: 'delivered', tab: 'acceptance' }])
})

test('recent Main uses newest message, not rename time, and scopes ungrouped chats to global home', () => {
  const sessions = [chat('local'), { ...chat('global'), projectId: null, updatedAt: old }, chat('busy'),
    { ...chat('removed'), projectId: 'gone' }, { ...chat('archive'), archived: true },
    { ...chat('record'), target: 'task' }, chat('empty')]
  const snapshot = { ...base, sessions: [...sessions, chat('no-message')], busySessionIds: ['busy'], emptySessionIds: ['empty'],
    recentSessions: [...sessions.map(({ id }) => ({ id, lastMessageAt: old })), { id: 'global', lastMessageAt: now }],
  } as unknown as Snapshot
  const groups = homeItems(snapshot, null, [])
  assert.deepEqual(titles(groups.recent), ['global', 'local'])
  assert.equal(groups.recent[1].updatedAt, old)
  assert.deepEqual(titles(groups.running), ['busy'])
  assert.deepEqual(titles(homeItems(snapshot, 'p', []).recent), ['local'])
})

test('Git recents require matching live Main; pending actions outrank busy and recent', () => {
  const sessions = [chat('same'), chat('busy'), { ...chat('ask'), pendingQuestionId: 'q' },
    { ...chat('proposal'), pendingProposal: {} }, chat('browser'), { ...chat('archive'), archived: true }]
  const snapshot = { ...base, sessions: [chat('same')], recentSessions: sessions.map(item => ({ ...item,
    engineProjectId: 'git', lastMessageAt: old })) } as unknown as Snapshot
  const data = { sessions, tasks: [], busySessionIds: ['busy', 'browser', 'ask', 'proposal'],
    browserHandoffs: { browser: 'handoff' } } as unknown as EngineSnapshot
  assert.deepEqual(homeItems(snapshot, null, []).recent, [])
  assert.deepEqual(homeItems(snapshot, null, [{ ...identity, engineProjectId: 'other', data }]).recent, [])
  const groups = homeItems(snapshot, 'p', [{ ...identity, data }])
  assert.deepEqual(titles(groups.attention), ['ask', 'proposal', 'browser'])
  assert.deepEqual(titles(groups.running), ['busy'])
  assert.deepEqual(groups.recent.map(i => i.target), [{ kind: 'runtime', ...identity, view: { page: 'chat', id: 'same' } }])
})

test('project paths and live instance identity determine which Git projects are read', () => {
  const projects = [{ id: 'p', path: '/repo', name: 'Project', branch: 'main' }]
  const live = { id: 'git', path: '/repo', runtimeId: 'live', status: 'running' }
  const summaries = [live, { ...live, path: '/other' }, { ...live, runtimeId: null },
    { ...live, status: 'stopped' }, { ...live, status: 'stopping' }] as Parameters<typeof homeProjects>[2]
  assert.deepEqual(homeProjects(projects, null, summaries).map(item => item.identity), [identity])
  assert.deepEqual(homeProjects(projects, 'another', summaries), [])
})

test('a stale link cannot switch to a new review, archived chat, task record or deleted task', () => {
  const target = (view: HomeRuntime['view']): HomeRuntime => ({ ...identity, kind: 'runtime', view })
  const data = { sessions: [chat('s'), { ...chat('old'), archived: true }, { ...chat('t'), target: 'task' }],
    tasks: [{ id: 'r', status: 'pending_review', deliverySummary: { revision: 4 } }, { id: 'gone', deletedAt: now }],
  } as unknown as EngineSnapshot
  assert.ok(homeViewAvailable(target({ page: 'chat', id: 's' }), data))
  for (const id of ['old', 't', 'missing']) assert.ok(!homeViewAvailable(target({ page: 'chat', id }), data))
  assert.ok(!homeViewAvailable(target({ page: 'task', id: 'gone' }), data))
  assert.ok(!homeViewAvailable(target({ page: 'task', id: 'r', revision: 3 }), data))
  assert.ok(homeViewAvailable(target({ page: 'task', id: 'r', revision: 4 }), data))
})

test('Git board excludes trash and pre-start running tasks, links the exact review revision', () => {
  const task = (status: string) => ({ id: status, title: status, status, updatedAt: now })
  const data = { sessions: [], busySessionIds: [], tasks: [task('queued'), { ...task('running'), implementationStarted: false },
    { ...task('completed'), deletedAt: now }, { ...task('pending_review'), deliverySummary: { revision: 7 } },
    task('paused'), task('failed'), task('running'), task('completed')] } as unknown as EngineSnapshot
  const groups = homeItems(base as unknown as Snapshot, null, [{ ...identity, data }])
  assert.deepEqual(titles(groups.attention), ['pending_review', 'paused', 'failed'])
  assert.deepEqual(groups.attention[0].target, { kind: 'runtime', ...identity, view: { page: 'task', id: 'pending_review', revision: 7 } })
  assert.deepEqual(titles(groups.running), ['running'])
  assert.deepEqual(titles(groups.done), ['completed'])
})

test('recent completions mix legacy updates with Git deliveries by instant, leaving unknown deliveries last', () => {
  const snapshot = { ...base, tasks: [
    { id: 'legacy', title: 'legacy', projectId: 'p', status: 'delivered', updatedAt: old },
  ] } as unknown as Snapshot
  const earlier = '2026-01-01T07:00:00+08:00'
  const later = '2025-12-31T20:00:00-05:00'
  const completed = (id: string, updatedAt: string, deliveredAt?: string) => ({
    id, title: id, status: 'completed', updatedAt, result: deliveredAt ? { deliveredAt } : undefined,
  })
  const data = { sessions: [], tasks: [
    completed('missing', now), completed('earlier', now, earlier),
    completed('invalid', now, 'bad'), completed('later', old, later),
  ] } as unknown as EngineSnapshot
  const { done } = homeItems(snapshot, null, [{ ...identity, data }])
  assert.deepEqual(titles(done), ['later', 'legacy', 'earlier', 'missing', 'invalid'])
  assert.deepEqual(done.map(item => item.updatedAt), [later, old, earlier, '', ''])
})
