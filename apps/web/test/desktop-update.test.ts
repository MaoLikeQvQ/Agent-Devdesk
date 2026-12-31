import assert from 'node:assert/strict'
import test from 'node:test'
import { AlertDialog, Button, Switch, Theme } from '@radix-ui/themes'
import { emit } from '@tauri-apps/api/event'
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { Children, createElement, isValidElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { updateSession, type UpdateState } from '../src/features/settings/update-session'
import { UpdatePanel } from '../src/features/settings/update-settings'
import { copy } from '../src/shared/i18n/zh-CN'
import { desktopUpdates, type UpdateBridge, type UpdateSnapshot } from '../src/shared/platform/desktop-update'

const labels = copy.updates
const idle: UpdateSnapshot = { revision: 1, current: '1.0.0', phase: 'idle', autoCheck: true, autoDownload: true, downloaded: 0 }
const ready: UpdateSnapshot = { ...idle, revision: 5, phase: 'ready', version: '1.1.0', candidate: 'verified-a' }

type Control = {
  children?: ReactNode; 'aria-label'?: string; checked?: boolean; disabled?: boolean; open?: boolean
  onCheckedChange(value: boolean): Promise<void>; onClick(): Promise<void>; onOpenChange(open: boolean): void
}

// Exercise the handlers on the actual Radix elements, including the portalled confirmation.
function control(tree: ReactNode, type: unknown, label?: string) {
  let match: Control | undefined
  function visit(node: ReactNode) {
    if (!isValidElement<Control>(node)) return
    const { props } = node
    if (node.type === type && (!label || props['aria-label'] === label || Children.toArray(props.children).includes(label))) match = props
    else Children.forEach(props.children, visit)
  }
  visit(tree)
  assert.ok(match, label)
  return match
}

function page(overrides: Partial<UpdateBridge> = {}) {
  let state: UpdateState = {}
  let receive!: (snapshot: UpdateSnapshot) => void
  const actions = updateSession({
    subscribe: async listener => { receive = listener; return () => {} }, status: async () => idle,
    preferences: async () => assert.fail(), check: async () => assert.fail(),
    download: async () => assert.fail(), install: async () => assert.fail(), ...overrides,
  }, next => { state = next })
  const panel = () => UpdatePanel({ state, actions })
  return {
    actions, send: (snapshot: UpdateSnapshot) => receive(snapshot), state: () => state,
    button: (label: string) => control(panel(), Button, label), toggle: (label: string) => control(panel(), Switch, label),
    dialog: () => control(panel(), AlertDialog.Root), html: () => renderToStaticMarkup(createElement(Theme, null, panel())),
  }
}

test('网页、子窗口和嵌入页无更新桥；主窗口只使用受限命令和 desktop-update 事件', async t => {
  for (const key of ['window', 'isTauri']) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key)
    t.after(() => { if (old) Object.defineProperty(globalThis, key, old); else Reflect.deleteProperty(globalThis, key) })
  }
  const win = { crypto: globalThis.crypto, top: {} }
  win.top = win
  Object.assign(globalThis, { window: win, isTauri: false })
  assert.equal(desktopUpdates(), undefined)
  Object.assign(globalThis, { isTauri: true })
  mockWindows('preview')
  assert.equal(desktopUpdates(), undefined)
  mockWindows('main')
  win.top = {}
  assert.equal(desktopUpdates(), undefined)
  win.top = win
  const bridge = desktopUpdates()
  assert.ok(bridge)
  const calls: unknown[] = []
  mockIPC((cmd, args) => { calls.push([cmd, args]); return idle }, { shouldMockEvents: true })
  const p = page(bridge)
  await p.actions.start()
  await p.actions.preference(idle, 'autoCheck', false)
  await p.actions.check(idle)
  const available = { ...ready, phase: 'available' as const, revision: 4 }
  await emit('desktop-update', available)
  await p.actions.download(available)
  await emit('desktop-update', ready)
  p.actions.prompt(ready, true)
  await p.actions.confirm(ready)
  assert.deepEqual(calls, [
    ['update_status', {}], ['update_preferences', { autoCheck: false, autoDownload: true }], ['update_check', {}],
    ['update_download', { revision: 4 }], ['update_install', { candidate: 'verified-a' }],
  ])
  p.actions.dispose()
  await Promise.resolve()
  await emit('desktop-update', { ...idle, revision: 6 })
  assert.equal(p.state().snapshot, ready)
})

test('两个开关各自保存，重开读取桌面偏好；手动检查和下载不重复，日志为纯文本', async () => {
  let saved = idle
  let checks = 0, downloads = 0
  const p = page({
    preferences: async value => (saved = { ...saved, ...value, revision: saved.revision + 1 }),
    check: async () => {
      checks++
      return { ...saved, revision: 4, phase: 'available', version: '1.1.0', notes: '<img src="remote">\n[link](https://example.org)' }
    },
    download: async () => { downloads++; return { ...ready, phase: 'downloading', downloaded: 500_000 } },
  })
  await p.actions.start()
  assert.match(p.html(), /当前版本 1\.0\.0/)
  await p.toggle(labels.autoDownload).onCheckedChange(false)
  assert.equal(p.toggle(labels.autoCheck).checked, true)
  await p.toggle(labels.autoCheck).onCheckedChange(false)
  assert.equal(saved.autoDownload, false)
  const reopened = page({ status: async () => saved })
  await reopened.actions.start()
  for (const key of [labels.autoCheck, labels.autoDownload]) assert.equal(reopened.toggle(key).checked, false)
  const check = p.button(labels.check)
  await Promise.all([check.onClick(), check.onClick()])
  assert.equal(checks, 1)
  assert.match(p.html(), /新版本 1\.1\.0[\s\S]*&lt;img[^\n]+\n\[link\]/)
  assert.doesNotMatch(p.html(), /<img|<a /)
  assert.match(p.html(), /下载并安装重启|下载、安装并重启/)
  const download = p.button(labels.download)
  await Promise.all([download.onClick(), download.onClick()])
  assert.equal(downloads, 1)
  assert.equal(p.button(labels.check).disabled, true)
  assert.match(p.html(), /已下载 500 kB/)
  assert.doesNotMatch(p.html(), /role="progressbar"|kB · \d+%/)
  p.send({ ...ready, revision: 6, phase: 'downloading', downloaded: 500_000, total: 2_000_000 })
  assert.match(p.html(), /500 kB \/ 2 MB · 25%[\s\S]*role="progressbar"/)
  p.send({ ...ready, revision: 7, phase: 'verifying' })
  assert.ok(p.html().includes(labels.phase.verifying))
  assert.doesNotMatch(p.html(), />安装并重启<\/button>/)
})

test('延后、候选更换和忙碌或未知状态均须重新确认，双击只安装当前候选一次', async () => {
  const installs: string[] = []
  const p = page({ status: async () => ready, install: async candidate => {
    installs.push(candidate)
    return { ...ready, candidate, revision: 6 + installs.length, phase: 'deferred', error: installs.length === 1 ? 'busy' : 'unknown' }
  } })
  await p.actions.start()
  assert.equal(p.button(labels.install).disabled, false)
  p.dialog().onOpenChange(true)
  assert.equal(p.dialog().open, true)
  assert.ok(p.button(labels.later))
  p.dialog().onOpenChange(false)
  const stale = p.button(labels.confirm)
  await stale.onClick()
  p.dialog().onOpenChange(true)
  p.send({ ...ready, candidate: 'verified-b', revision: 6 })
  assert.equal(p.dialog().open, false)
  await stale.onClick()
  assert.deepEqual(installs, [])
  for (const reason of ['busy', 'unknown'] as const) {
    p.dialog().onOpenChange(true)
    const confirm = p.button(labels.confirm)
    await Promise.all([confirm.onClick(), confirm.onClick()])
    assert.equal(p.dialog().open, false)
    assert.ok(p.html().includes(labels.errors[reason]))
    await p.button(labels.confirm).onClick()
  }
  assert.deepEqual(installs, ['verified-b', 'verified-b'])
  p.send({ ...ready, revision: 9, phase: 'installing' })
  assert.equal(p.toggle(labels.autoDownload).disabled, true)
  assert.equal(p.button(labels.check).disabled, true)
  p.send({ ...ready, revision: 10, candidate: undefined })
  assert.doesNotMatch(p.html(), />安装并重启<\/button>/)
})

test('区分无发布、无更新及各类异常，失败只允许重新检查，不沿用安装入口', async () => {
  const p = page({ check: async () => ({ ...idle, revision: 100, phase: 'checking' }) })
  await p.actions.start()
  let revision = 1
  for (const phase of ['unpublished', 'current'] as const) {
    p.send({ ...idle, phase, revision: ++revision })
    assert.ok(p.html().includes(labels.phase[phase]))
    assert.doesNotMatch(p.html(), /role="alert"/)
  }
  for (const error of Object.keys(labels.errors) as (keyof typeof labels.errors)[]) {
    p.send({ ...ready, phase: 'error', error, revision: ++revision, retryAfter: '60' })
    const markup = p.html()
    assert.ok(markup.includes(labels.errors[error]), error)
    assert.doesNotMatch(markup, />安装并重启<\/button>|无可用更新/)
    if (error === 'limited') assert.match(markup, /60 秒后/)
  }
  await p.button(labels.recheck).onClick()
  assert.ok(p.html().includes(labels.phase.checking))
  assert.equal(p.button(labels.check).disabled, true)
})

test('先订阅再读取，旧快照、乱序事件、过期失败和卸载后的回调不会覆盖新状态', async () => {
  const pending = Promise.withResolvers<UpdateSnapshot>()
  const p = page({ status: async () => { p.send(ready); return idle }, check: () => pending.promise })
  await p.actions.start()
  assert.equal(p.state().snapshot, ready)
  const checking = p.button(labels.check).onClick()
  const latest = { ...idle, revision: 6, phase: 'current' as const }
  p.send(latest)
  p.send(ready)
  pending.reject(new Error('private IPC details'))
  await checking
  assert.equal(p.state().failure, undefined)
  assert.equal(p.state().snapshot, latest)
  p.actions.dispose()
  p.send({ ...ready, revision: 7 })
  assert.equal(p.state().snapshot, latest)
  const listener = Promise.withResolvers<() => void>()
  let stopped = 0, reads = 0
  const closed = page({ subscribe: () => listener.promise, status: async () => { reads++; return idle } })
  const loading = closed.actions.start()
  closed.actions.dispose()
  listener.resolve(() => { stopped++ })
  await loading
  assert.equal(stopped, 1)
  assert.equal(reads, 0)
})

test('订阅异常可重试，偏好写入失败保留原值且不显示原始 IPC 错误', async () => {
  let attempts = 0
  const p = page({
    subscribe: async () => { if (!attempts++) throw new Error('private'); return () => {} },
    preferences: async () => { throw new Error('private') },
  })
  await p.actions.start()
  assert.ok(p.html().includes(labels.disconnected))
  await p.button(copy.retry).onClick()
  await p.toggle(labels.autoCheck).onCheckedChange(false)
  assert.equal(p.toggle(labels.autoCheck).checked, true)
  assert.ok(p.html().includes(labels.errors.preferences))
  assert.doesNotMatch(p.html(), /private/)
})
