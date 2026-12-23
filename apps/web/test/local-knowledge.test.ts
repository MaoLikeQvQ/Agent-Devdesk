import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { LocalAnswer } from '@agent-devdesk/contracts/engine/knowledge.js'
import { Theme } from '@radix-ui/themes'
import { Children, createElement as h, isValidElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { KnowledgePanel, LocalResult } from '../src/features/knowledge/local-knowledge'
import { localQuestions, type LocalState } from '../src/features/knowledge/local-question'
import { ProjectKnowledge, WorkspaceKnowledge } from '../src/features/knowledge/workspace-knowledge'
import { Description, Roles } from '../src/features/runtime/knowledge/common'
import { rememberKnowledge, restoringKnowledge } from '../src/features/runtime/views/navigation'
import { useUi } from '../src/features/workbench/workbench-state'
import { api } from '../src/shared/api/client'
import { copy } from '../src/shared/i18n/zh-CN'

const labels = copy.localKnowledge
const q = '发布前应该做哪些检查？'
const empty: LocalAnswer = { coverage: 'complete', groups: [], citations: [] }
const answer: LocalAnswer = {
  coverage: 'complete',
  groups: [
    { owner: '收银台', scope: 'project', conflicts: [],
      facts: [{ text: '必须通过退款回归', condition: '支付模块生产发布前', citations: ['payment'] }],
      suggestions: [{ text: '核对退款回归通过结果', citations: ['payment'] }] },
    { owner: '库存服务', scope: 'project', conflicts: [],
      facts: [{ text: '并发扣减测试，确认不超卖', condition: '仅当修改库存扣减逻辑时', citations: ['stock'] }],
      suggestions: [{ text: '核对扣减总量不超过可用库存', citations: ['stock'] }] },
  ],
  citations: [
    { key: 'stock', entryId: 'K-1', title: '发布', version: 3, owner: '库存服务', source: '手动添加',
      quote: '仅当修改库存扣减逻辑时，发布前做并发扣减测试，确认不超卖' },
    { key: 'payment', entryId: 'K-1', title: '发布', version: 3, owner: '收银台', source: '自动学习',
      quote: '支付模块生产发布前必须通过退款回归' },
  ],
}

function html(node: ReactNode) {
  return renderToStaticMarkup(h(Theme, null, node))
}

// Invoke the handlers wired to the actual Radix controls, without a browser or DOM dependency.
type Control = {
  'aria-label'?: string; children?: ReactNode; disabled?: boolean
  onClick: () => void | Promise<void>
  onCompositionStart: () => void; onCompositionEnd: () => void
  onKeyDown: ReturnType<typeof localQuestions>['keyDown']
}
function control(tree: ReactNode, label: string) {
  let found: Control | undefined
  function visit(node: ReactNode) {
    if (!isValidElement<Control>(node)) return
    const props = node.props
    if (props['aria-label'] === label || Children.toArray(props.children).includes(label)) found = props
    else Children.forEach(props.children, visit)
  }
  visit(tree)
  assert.ok(found, label)
  return found
}

function page(ask = api.engine.askLocal, timeout?: number) {
  const states: LocalState[] = [{ phase: 'home' }]
  const questions = localQuestions(ask, state => states.push(state), timeout)
  return {
    states, questions,
    panel: (draft = '') => KnowledgePanel({
      state: states.at(-1)!, draft, setDraft() {}, questions, input: { current: null }, cancel: { current: null },
      children: h('div', null, '管理内容'),
    }),
    result: () => LocalResult({ state: states.at(-1)!, retry: questions.submit }),
  }
}

function enter(value: string, overrides = {}) {
  return { key: 'Enter', currentTarget: { value }, nativeEvent: {}, preventDefault() {}, ...overrides } as React.KeyboardEvent<HTMLTextAreaElement>
}

test('工作台、刷新和运行中工程首页忽略旧范围，不预载资料，首问仅 POST 问题到本机根路由', async t => {
  const calls: [string, RequestInit][] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push([url, init])
    return Response.json(answer)
  })
  const prior = useUi.getState()
  t.after(() => useUi.setState(prior, true))
  const owner = { id: 'P-000000000001', name: '收银台', path: '/synthetic/checkout', branch: 'test' }
  const project = api.engine.project({ ...owner, status: 'running', runtimeId: 'run-a', active: true,
    activeTasks: 0, activeSessions: 0, preparation: [], error: null })
  const workspace = h(WorkspaceKnowledge, { projects: [owner], sessions: [], initialProjectId: owner.id, openSession: () => assert.fail() })
  const runtime = h(ProjectKnowledge, { project, snapshot: { tasks: [], sessions: [] }, go: () => assert.fail() })
  for (const [index, entry] of [workspace, workspace, runtime].entries()) {
    useUi.setState({ knowledgeScope: index ? 'overview' : 'old-project', sessionId: 'old-session' })
    const markup = html(entry)
    assert.match(markup, /<textarea[^>]*aria-label="向知识库提问"/)
    assert.match(markup, /<button[^>]*aria-label="发送问题"/)
    assert.match(markup, /管理知识库/)
    assert.doesNotMatch(markup, /combobox|<select|知识范围|收银台|knowledge-stage-page|local-group/)
    assert.equal(calls.length, index)
    const home = page()
    const form = home.panel('  ' + q + '  ')
    if (index === 2) await control(form, labels.prompt).onKeyDown(enter(q))
    else await control(form, labels.send).onClick()
    assert.equal(calls.length, index + 1)
    const [url, init] = calls[index]
    assert.equal(url, '/api/knowledge/ask-local')
    assert.equal(init.method, 'POST')
    assert.deepEqual(JSON.parse(String(init.body)), { q })
    assert.equal(init.cache, 'no-store')
    assert.equal(init.redirect, 'error')
    assert.ok(init.signal instanceof AbortSignal)
    assert.deepEqual(home.states.at(-1), { phase: 'answered', q, answer })
    const sections = html(home.panel()).match(/<section class="local-group">[\s\S]*?<\/section>/g) ?? []
    assert.equal(sections.length, 2)
    for (const [i, section] of sections.entries()) {
      const group = answer.groups[i]
      const evidence = answer.citations[1 - i]
      assert.ok(section.includes(group.owner) && !section.includes(answer.groups[1 - i].owner))
      assert.ok(section.includes(labels.condition + group.facts[0].condition))
      assert.ok(section.includes(group.suggestions[0].text))
      assert.equal(section.split(evidence.quote).length, 3) // fact and suggestion
      assert.match(section, /local-suggestions[\s\S]*<details><summary>查看依据（1）[\s\S]*K-1[\s\S]*版本 3/)
    }
    home.questions.dispose()
  }
  assert.equal(calls.length, 3)
})

test('本机问答隐藏依据中的内部角色，保留项目、版本、条目和引用原文', () => {
  const citations = answer.citations.map(item => ({ ...item, source: '角色记忆 · taskLead、worker', quote: '执行 worker.test.ts' }))
  const markup = html(h(LocalResult, { state: { phase: 'answered', q, answer: { ...answer, citations } }, retry() {} }))
  assert.doesNotMatch(markup, /角色记忆|taskLead、worker/)
  assert.match(markup, /库存服务 · 发布[\s\S]*K-1[\s\S]*版本 3 · 记忆[\s\S]*执行 worker.test.ts/)
})

test('来源保留版本和状态，不显示内部分类，未分组仅允许授权给未分组对话', () => {
  const controls = html(h(Roles, { roles: ['taskLead'], change() {} }))
  assert.match(controls, /使用范围 · 已授权/)
  assert.match(controls, /任务安排/)
  const ungrouped = html(h(Roles, { roles: [], change() {}, ungrouped: true }))
  assert.match(ungrouped, /仅自己/)
  assert.match(ungrouped, /未分组对话/)
  assert.doesNotMatch(ungrouped, /任务安排|分工执行/)
  const description = html(h(Description, { item: {
    id: 'M-1', version: 4, title: '发布', content: '部署检查', kind: 'preference', status: 'disabled',
    source: { id: 'M-1', kind: 'memory', label: '全局 · taskLead', version: '4' },
    tags: ['内部标签'], roles: ['taskLead'], topic: '', updatedAt: '',
  } }))
  assert.match(description, /记忆 · 版本 4[\s\S]*已停用/)
  assert.doesNotMatch(controls + description, /角色记忆|长期记忆|短期记忆|内部标签|taskLead|worker|偏好|决策/)
})

test('刷新只恢复页面标记，旧范围、提问、管理状态不写入导航记录', t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'history')
  const history = { state: null as unknown, replaceState(value: unknown) { this.state = value } }
  Object.defineProperty(globalThis, 'history', { configurable: true, value: history })
  t.after(() => old ? Object.defineProperty(globalThis, 'history', old) : Reflect.deleteProperty(globalThis, 'history'))
  assert.equal(restoringKnowledge(), false)
  rememberKnowledge(true)
  assert.equal(restoringKnowledge(), true)
  assert.equal(history.state, 'agent-devdesk:knowledge')
  rememberKnowledge(false)
  assert.equal(restoringKnowledge(), false)
})

test('空白、输入法确认、换行和长按不提交；回车后点击同题不重复请求', async () => {
  const calls: string[] = []
  const home = page(async text => { calls.push(text); return empty })
  assert.equal(control(home.panel('  '), labels.send).disabled, true)
  const input = control(home.panel(q), labels.prompt)
  input.onCompositionStart()
  await input.onKeyDown(enter(q))
  await control(home.panel(q), labels.send).onClick()
  input.onCompositionEnd()
  await input.onKeyDown(enter(' '))
  for (const flags of [{ nativeEvent: { isComposing: true } }, { keyCode: 229 }, { shiftKey: true }, { repeat: true }]) {
    await input.onKeyDown(enter(q, flags))
  }
  assert.deepEqual(calls, [])
  const pending = input.onKeyDown(enter(q))
  const button = control(home.panel(q), labels.send)
  assert.equal(button.disabled, true)
  await button.onClick()
  await pending
  assert.deepEqual(calls, [q])
  assert.ok(html(home.result()).includes(labels.empty))
  assert.ok(!html(home.result()).includes(copy.retry))
})

test('全局与未分组单独标识，依据按纯文本显示，不渲染外链或加载远程图片', async () => {
  const scopes = ['global', 'ungrouped'] as const
  const home = page(async () => ({
    coverage: 'complete',
    groups: scopes.map(scope => ({ owner: labels.scope[scope], scope, conflicts: [], suggestions: [],
      facts: [{ text: '查看发布记录', citations: [scope] }] })),
    citations: scopes.map(key => ({ ...answer.citations[0], key, owner: labels.scope[key],
      quote: '<img src="https://example.invalid/test">' })),
  }))
  await home.questions.submit(q)
  const markup = html(home.result())
  assert.match(markup, /<h3>全局<\/h3>[\s\S]*<h3>未分组<\/h3>/)
  assert.match(markup, /&lt;img/)
  assert.doesNotMatch(markup, /<img|<a /)
})

test('同条件冲突显示双方引文；部分覆盖和完整无匹配分开提示', async () => {
  const payment = answer.citations[1]
  const conflict: LocalAnswer = {
    coverage: 'partial', citations: [payment, { ...payment, key: 'other', version: 5, entryId: 'K-2', quote: '无需退款回归' }],
    groups: [{ owner: payment.owner, scope: 'project', facts: [], suggestions: [],
      conflicts: [{ text: '退款回归要求相反', citations: ['payment', 'other'] }] }],
  }
  const home = page(async () => conflict)
  await home.questions.submit(q)
  const markup = html(home.result())
  assert.ok(markup.includes(labels.partial) && markup.includes(labels.insufficient))
  assert.match(markup, /存在冲突[\s\S]*查看依据（2）[\s\S]*必须通过退款回归[\s\S]*版本 5[\s\S]*无需退款回归/)
  const partial = page(async () => ({ ...empty, coverage: 'partial' }))
  await partial.questions.submit(q)
  const notice = html(partial.result())
  assert.ok(notice.includes(labels.partialEmpty) && notice.includes(copy.retry))
  assert.ok(!notice.includes(labels.empty))
})

test('失败清空旧依据，隐藏服务内部错误，仅显式重试原题', async t => {
  const queries: string[] = []
  t.mock.method(globalThis, 'fetch', async (_: string, init: RequestInit) => {
    queries.push(JSON.parse(String(init.body)).q)
    if (queries.length === 2) return Response.json({ code: 'LOCAL_CHANGED', message: '私有目录' }, { status: 409 })
    return Response.json(queries.length === 1 ? answer : empty)
  })
  const home = page()
  await home.questions.submit(q)
  await home.questions.submit('新问题')
  const failure = html(home.result())
  assert.match(failure, /role="alert"/)
  assert.ok(failure.includes(labels.failure.LOCAL_CHANGED))
  assert.doesNotMatch(failure, /私有目录|收银台|退款回归/)
  assert.deepEqual(queries, [q, '新问题'])
  await control(home.result(), copy.retry).onClick()
  assert.deepEqual(queries, [q, '新问题', '新问题'])
  assert.ok(html(home.result()).includes(labels.empty))
})

test('管理和返回只切换页面，不重放或带入管理范围；切页和卸载后忽略迟到返回', async t => {
  const prior = useUi.getState()
  t.after(() => useUi.setState(prior, true))
  const calls: string[] = []
  const signals: AbortSignal[] = []
  const late = Promise.withResolvers<LocalAnswer>()
  const home = page(async (text, signal) => {
    signals.push(signal)
    calls.push(text)
    return calls.length === 1 ? late.promise : answer
  })
  const pending = home.questions.submit('旧问题')
  control(home.panel(), labels.manage).onClick()
  assert.ok(signals[0].aborted)
  assert.ok(html(home.panel()).includes('管理内容'))
  useUi.setState({ knowledgeScope: null })
  control(home.panel(), labels.back).onClick()
  assert.doesNotMatch(html(home.panel()), /管理内容|旧问题/)
  assert.deepEqual(calls, ['旧问题'])
  await control(home.panel(q), labels.send).onClick()
  late.resolve(empty)
  await pending
  assert.deepEqual(home.states.at(-1), { phase: 'answered', q, answer })
  assert.equal(useUi.getState().knowledgeScope, null)
  const leaving = home.questions.submit('切换工程')
  home.questions.dispose()
  assert.ok(signals[2].aborted)
  await leaving
  assert.deepEqual(home.states.map(s => s.phase), ['home', 'waiting', 'manage', 'home', 'waiting', 'answered', 'waiting'])
})

test('取消立即可用；再次提问时乱序成功、失败和清理都不能改变新请求', async () => {
  const pending = Array.from({ length: 4 }, () => Promise.withResolvers<LocalAnswer>())
  const signals: AbortSignal[] = []
  const home = page((_, signal) => pending[signals.push(signal) - 1].promise)
  const cancelled = home.questions.submit('取消')
  control(home.panel(), copy.cancel).onClick()
  assert.ok(signals[0].aborted)
  assert.ok(html(home.panel()).includes(labels.cancelled))
  const first = home.questions.submit('旧题')
  const second = home.questions.submit('另一个旧题')
  assert.ok(signals[1].aborted)
  pending[1].resolve(empty)
  await first
  const latest = home.questions.submit(q)
  assert.ok(signals[2].aborted) // first's finally did not drop second's controller
  pending[3].resolve(answer)
  await latest
  pending[2].reject(new Error('迟到的失败'))
  pending[0].resolve(empty)
  await Promise.all([cancelled, second])
  assert.deepEqual(home.states.map(s => s.phase), ['home', 'waiting', 'cancelled', 'waiting', 'waiting', 'waiting', 'answered'])
  assert.deepEqual(home.states.at(-1), { phase: 'answered', q, answer })
})

test('不响应取消的传输超时也能退出等待，保留正在组合的下一题', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const late = Promise.withResolvers<LocalAnswer>()
  const signals: AbortSignal[] = []
  const home = page((_, signal) => signals.push(signal) === 1 ? late.promise : Promise.resolve(empty), 50)
  const pending = home.questions.submit(q)
  const input = control(home.panel('新题'), labels.prompt)
  input.onCompositionStart()
  t.mock.timers.tick(50)
  assert.ok(signals[0].aborted)
  assert.deepEqual(home.states.at(-1), { phase: 'failed', code: 'LOCAL_TIMEOUT', q })
  await input.onKeyDown(enter('新题'))
  assert.equal(signals.length, 1)
  input.onCompositionEnd()
  await input.onKeyDown(enter('新题'))
  late.resolve(answer)
  await pending
  assert.deepEqual(home.states.at(-1), { phase: 'answered', q: '新题', answer: empty })
})
