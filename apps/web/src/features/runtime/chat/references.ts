import { chatReferenceSchema, type ChatReference } from '@agent-devdesk/contracts/engine/contracts.js'
import type { Draft } from '../../session/drafts'

export type Candidate = import('@agent-devdesk/contracts').ChatCandidate
export const contextCommands = ['context', 'compact', 'memory', 'usage'] as const
export type ContextCommand = typeof contextCommands[number]
export const commands = ['new', 'resume', 'model', 'thinking', ...contextCommands] as const
export type Command = typeof commands[number]

export function availableCommands(main: boolean) {
  return commands.filter(name => main || (name !== 'new' && name !== 'thinking'))
}

export function referenceLabel(ref: ChatReference) {
  return ref.kind === 'file' ? '@' + ref.path : '$' + ref.name
}

export function triggerAt(draft: Draft, caret: number) {
  const before = draft.text.slice(0, caret)
  if (/^\/[a-z]*$/.test(before) && caret === draft.text.length) {
    return { kind: 'command' as const, start: 0, query: before.slice(1) }
  }
  const match = before.match(/(?:^|[\s\p{Script=Han}，。！？；：、（【「“(\[,:])([@$＠＄])([^\s@$＠＄`]{0,500})$/u)
  if (!match || before.split('`').length % 2 === 0) return
  const file = match[1] === '@' || match[1] === '＠'
  if (!file && /^(?:[({\d]|[A-Z_][A-Z_0-9]*$)/.test(match[2])) return
  const start = caret - match[2].length - 1
  if (draft.references?.some(ref => start < ref.end && caret > ref.start)) return
  return { kind: file ? 'file' as const : 'skill' as const, start, query: match[2] }
}

// Use the post-edit caret to disambiguate repeated text. A reference is never
// inferred from a label, and edits inside its span unlink it.
export function editText(draft: Draft, text: string, caret: number) {
  if (!draft.references?.length) return { ...draft, text, references: [] as ChatReference[] }
  const old = draft.text
  const delta = text.length - old.length
  let start = 0
  const end = caret - delta
  while (start < Math.min(caret, end) && old[start] === text[start]) start++
  const references: ChatReference[] = []
  for (const ref of draft.references) {
    if (ref.end <= start) references.push(ref)
    else if (ref.start >= end && text.slice(ref.start + delta, ref.end + delta) === referenceLabel(ref)) {
      references.push({ ...ref, start: ref.start + delta, end: ref.end + delta })
    }
  }
  return { ...draft, text, references }
}

export function insertReference(draft: Draft, start: number, caret: number, item: Candidate) {
  const label = 'path' in item ? '@' + item.path : '$' + item.name
  const end = start + label.length
  const ref: ChatReference = 'path' in item
    ? { kind: 'file', path: item.path, workspace: item.workspace, start, end }
    : { kind: 'skill', id: item.id, name: item.name, start, end }
  const text = draft.text.slice(0, start) + label + ' ' + draft.text.slice(caret)
  const updated = editText(draft, text, end + 1)
  updated.references.push(ref)
  updated.references.sort((a, b) => a.start - b.start)
  return { updated, caret: end + 1 }
}

export function referencesForSend(draft: Draft) {
  const leading = draft.text.length - draft.text.trimStart().length
  return draft.references?.map(ref => ({ ...ref, start: ref.start - leading, end: ref.end - leading }))
}

export function decodeDraft(value: string | null): Draft {
  if (!value) return { text: '', files: [] }
  const { text, references, paths } = JSON.parse(value)
  if (paths !== undefined && (!Array.isArray(paths) || paths.some(item =>
    typeof item?.path !== 'string' || !item.path || typeof item.directory !== 'boolean'))) throw new Error()
  if (typeof text !== 'string' || text.length > 50000 || !Array.isArray(references) || references.length > 100) {
    throw new Error()
  }
  const checked: ChatReference[] = []
  for (const item of references) {
    const ref = chatReferenceSchema.parse(item)
    if (ref.start < (checked.at(-1)?.end ?? 0) || ref.end > text.length || text.slice(ref.start, ref.end) !== referenceLabel(ref)) {
      throw new Error()
    }
    checked.push(ref)
  }
  return { text, files: [], references: checked, ...(paths?.length ? { paths } : {}) }
}

export function encodeDraft(draft: Draft) {
  return JSON.stringify({ text: draft.text, references: draft.references ?? [], paths: draft.paths })
}
