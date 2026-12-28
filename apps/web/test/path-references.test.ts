import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mergePaths, splitPaths, withPaths } from '../src/features/session/path-references'
import { decodeDraft, encodeDraft } from '../src/features/runtime/chat/references'
import { messageBody } from '../src/features/session/drafts'

test('mixed drops append once in order, keeping the original draft intact', () => {
  const first = mergePaths([], ['/a', '/a'], ['/a'])
  const next = mergePaths(first, ['/a', '/b/a', '/c'], ['/c'])
  assert.equal(first.length, 1)
  assert.deepEqual(next, [{ path: '/a', directory: true }, { path: '/b/a', directory: false }, { path: '/c', directory: true }])
})

test('path-only drafts survive storage and send as text without uploads', async () => {
  const paths = mergePaths([], ['/a/空 格\n"', 'C:\\src\\test.ts'], [])
  const draft = decodeDraft(encodeDraft({ text: '', files: [], paths }))
  const result = await messageBody(draft)
  assert.deepEqual(result.attachments, [])
  assert.deepEqual(splitPaths(result.text), { body: '', paths })
  assert.deepEqual(splitPaths(withPaths('  @src test  ', paths)), { body: '@src test', paths })
  const text = '引用路径（文件或目录）：\n- 文件 not-json'
  assert.deepEqual(splitPaths(text), { body: text, paths: [] })
})
