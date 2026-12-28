import { useState } from 'react'
import { useDrafts, type Draft } from '../../session/drafts'
import { decodeDraft, encodeDraft } from './references'
import { chat } from './zh-CN'

// Reloads within this tab preserve the text and selected references only.
// File objects remain in the in-memory store until the tab closes or reloads.
export function useRuntimeDraft(id: string) {
  const key = 'agent-devdesk/draft/' + id
  const [initial] = useState(() => {
    try {
      return { draft: decodeDraft(sessionStorage.getItem(key)), warning: '' }
    } catch {
      return { draft: decodeDraft(null), warning: chat.draftUnavailable }
    }
  })
  const [warning, setWarning] = useState(initial.warning)
  const draft = useDrafts(state => state[id] ?? initial.draft)
  function save(next: Draft) {
    useDrafts.setState({ [id]: next })
    try {
      if (next.text || next.paths?.length) sessionStorage.setItem(key, encodeDraft(next))
      else sessionStorage.removeItem(key)
      setWarning('')
    } catch {
      setWarning(chat.draftUnavailable)
    }
  }
  function clear(sent: Draft) {
    if ((useDrafts.getState()[id] ?? initial.draft) === sent) save(decodeDraft(null))
  }
  return { draft, save, warning, clear }
}
