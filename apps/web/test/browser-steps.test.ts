import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseBrowserSteps } from '../src/features/task-setup/browser-steps'

test('accept a complete browser step array and preserve selectors and values exactly', () => {
  const steps = [
    { kind: 'goto', value: '/tasks' }, { kind: 'click', selector: 'button' },
    { kind: 'fill', selector: 'input', value: '' }, { kind: 'visible', selector: 'main' },
    { kind: 'text', selector: 'main', value: '  详情 ' }, { kind: 'exactText', selector: 'h1', value: '任务' },
    ...Array(27).fill({ kind: 'goto' }),
  ]
  assert.deepEqual(parseBrowserSteps(JSON.stringify(steps)), { steps })
})

test('reject malformed arrays and report which step failed without returning a partial draft', () => {
  for (const input of ['{', '[]', '{}', JSON.stringify(Array(41).fill({ kind: 'goto' }))]) {
    assert.ok('error' in parseBrowserSteps(input))
  }
  for (const step of [null, { kind: 'constructor' }, { kind: 'goto', url: '/tasks' }, { kind: 'goto', value: '//example.org' },
    { kind: 'click', selector: ' ' }, { kind: 'visible', selector: 'x'.repeat(2001) },
    { kind: 'text', selector: 'main' }, { kind: 'exactText', selector: 'main', value: ' ' },
    { kind: 'fill', selector: 'main', value: false }, { kind: 'fill', selector: 'main', value: 'x'.repeat(8001) }]) {
    const result = parseBrowserSteps(JSON.stringify([{ kind: 'goto' }, step]))
    assert.ok('error' in result)
    assert.match(result.error, /第 2 步/)
    assert.ok(!('steps' in result))
  }
})
