import assert from 'node:assert/strict'
import { test } from 'node:test'
import { availableCommands, decodeDraft, editText, encodeDraft, insertReference, referenceLabel, referencesForSend, triggerAt } from '../src/features/runtime/chat/references'

const skill = { id: 'S-a1', name: 'apply', description: 'Apply a change' }
const file = { path: 'src/你好 world.ts', name: '你好 world.ts', workspace: '/project' }

test('restore selected file and skill with exact UTF-16 offsets after leading whitespace is trimmed', () => {
  const draft = { text: '  🎯 @src  $app', files: [] }
  const first = insertReference(draft, 5, 9, file).updated
  const second = insertReference(first, first.text.indexOf('$'), first.text.length, skill).updated
  const saved = encodeDraft({ ...second, files: [new File(['hello'], 'private.txt')] })
  assert.ok(!saved.includes('private.txt'))
  const restored = decodeDraft(saved)
  assert.deepEqual(restored, second)
  const refs = referencesForSend(restored)!
  assert.equal(refs.length, 2)
  for (const ref of refs) assert.equal(restored.text.trim().slice(ref.start, ref.end), referenceLabel(ref))
  assert.throws(() => decodeDraft(saved.replace('world.ts', 'moved.ts')))
})

test('typing an identical name cannot steal identity, editing a selected label releases just that reference', () => {
  const ref = insertReference({ text: '$', files: [] }, 0, 1, skill).updated
  const doubled = editText(ref, '$apply $apply ', 7)
  assert.equal(doubled.references.length, 1)
  assert.equal(doubled.references[0].start, 7)
  const linked = insertReference(doubled, 0, 6, { ...skill, id: 'S-b2' }).updated
  const edited = editText(linked, linked.text.replace('apply', 'abc'), 4)
  assert.equal(edited.references.length, 1)
  assert.deepEqual(edited.references[0], { kind: 'skill', start: 6, end: 12, name: skill.name, id: skill.id })
})

test('only active token triggers completion and task sessions cannot start new Main or change thinking', () => {
  assert.equal(triggerAt({ text: 'hi@mail', files: [] }, 7), undefined)
  assert.deepEqual(triggerAt({ text: '看 @src', files: [] }, 6), { start: 2, kind: 'file', query: 'src' })
  assert.deepEqual(triggerAt({ text: '/th', files: [] }, 3), { start: 0, kind: 'command', query: 'th' })
  const selected = insertReference({ text: '$', files: [] }, 0, 1, skill).updated
  assert.equal(triggerAt(selected, 6), undefined)
  assert.deepEqual(availableCommands(false), ['resume', 'model', 'context', 'compact', 'memory', 'usage'])
  assert.deepEqual(availableCommands(true), ['new', 'resume', 'model', 'thinking', 'context', 'compact', 'memory', 'usage'])
})

test('Chinese text, punctuation and full-width symbols can introduce references without spaces', () => {
  for (const marker of ['@', '＠', '$', '＄']) {
    for (const prefix of ['', '看', '参考：', '（', '🎯 ']) {
      for (const query of ['', 'abc', '示例']) {
        const text = prefix + marker + query
        const kind = marker === '@' || marker === '＠' ? 'file' : 'skill'
        const pos = triggerAt({ text, files: [] }, text.length)
        assert.deepEqual(pos, { start: prefix.length, kind, query })
        const { updated } = insertReference({ text, files: [] }, pos!.start, text.length, kind === 'file' ? file : skill)
        assert.equal(updated.text, prefix + referenceLabel(updated.references[0]) + ' ')
      }
    }
  }
  for (const text of ['a@b.com', 'git@host', '$HOME', '${HOME}', '$(pwd)', '$100', '`foo @bar', '```sh\n$']) {
    assert.equal(triggerAt({ text, files: [] }, text.length), undefined, text)
  }
})
