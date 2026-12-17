import assert from 'node:assert/strict'
import { test } from 'node:test'
import { previewFragment } from '../src/features/runtime/prototype/navigation'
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
  assert.deepEqual(restoredView('a', [{ id: 'c', archived: true }]), { page: 'files' })
  assert.deepEqual(restoredView('a', [{ id: 'c' }]), { page: 'chat', id: 'c' })
  assert.deepEqual(restoredView('b', []), { page: 'board' })
  for (const key of values.keys()) values.set(key, '{')
  assert.deepEqual(readProjectTabs(), [])
  assert.deepEqual(restoredView('a', []), { page: 'board' })
})
