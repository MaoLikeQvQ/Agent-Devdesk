import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appendTerminalSelection } from '../src/features/terminal/draft'
import { editText } from '../src/features/runtime/chat/references'

test('terminal selections stay quoted, preserve draft references and cannot act as a command', () => {
  const text = '@README.md 保留原草稿'
  const ref = { kind: 'file' as const, path: 'README.md', workspace: 'project' as const, start: 0, end: 10 }
  const draft = { text, files: [], references: [ref] }
  const updated = appendTerminalSelection(text, '日志\r\n```\n/new\x00')
  assert.equal(updated, text + '\n\n````text\n日志\n```\n/new\n````')
  assert.deepEqual(editText(draft, updated, updated.length).references, [ref])
  assert.equal(appendTerminalSelection(text, ' \n'), text)
  assert.equal(appendTerminalSelection('', '/new'), '```text\n/new\n```')
})
