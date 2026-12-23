import type { LocalAnswer, LocalFailure } from '@agent-devdesk/contracts/engine/knowledge.js'

export type LocalState =
  | { phase: 'home' | 'manage' | 'cancelled' }
  | { phase: 'waiting'; q: string }
  | { phase: 'failed'; q: string; code: LocalFailure['code'] }
  | { phase: 'answered'; q: string; answer: LocalAnswer }

type Ask = (q: string, signal: AbortSignal) => Promise<LocalAnswer>

function failureCode(error: unknown): LocalFailure['code'] {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  switch (code) {
    case 'LOCAL_INVALID': case 'LOCAL_TIMEOUT': case 'LOCAL_BUSY': case 'LOCAL_CHANGED': return code
    default: return 'LOCAL_UNAVAILABLE'
  }
}

// One owner per mounted page. Invalidating the sequence also protects against transports
// that finish decoding JSON after abort, or never settle at all.
export function localQuestions(ask: Ask, publish: (state: LocalState) => void, timeoutMs = 8000) {
  let sequence = 0
  let active: { controller: AbortController; timer: ReturnType<typeof setTimeout>; q: string } | undefined
  let composing = false

  function invalidate() {
    sequence++
    if (!active) return
    clearTimeout(active.timer)
    active.controller.abort()
    active = undefined
  }

  async function submit(value: string) {
    const q = value.trim()
    if (!q || composing || q === active?.q) return
    invalidate()
    const id = sequence
    const controller = new AbortController()
    const timer = setTimeout(() => {
      if (id !== sequence) return
      invalidate()
      publish({ phase: 'failed', q, code: 'LOCAL_TIMEOUT' })
    }, timeoutMs)
    active = { controller, timer, q }
    publish({ phase: 'waiting', q })
    try {
      const answer = await ask(q, controller.signal)
      if (id === sequence) publish({ phase: 'answered', q, answer })
    } catch (error) {
      if (id === sequence) publish({ phase: 'failed', q, code: failureCode(error) })
    } finally {
      if (id === sequence) {
        clearTimeout(timer)
        active = undefined
      }
    }
  }

  return {
    submit,
    composition: (on: boolean) => { composing = on },
    keyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
      if (event.key !== 'Enter' || event.shiftKey || composing || event.nativeEvent.isComposing || event.keyCode === 229) return
      event.preventDefault()
      if (!event.repeat) return submit(event.currentTarget.value)
    },
    leave(phase: 'cancelled' | 'manage' | 'home') {
      invalidate()
      // A timeout or cancellation can happen while composing the next question.
      if (phase !== 'cancelled') composing = false
      publish({ phase })
    },
    dispose: invalidate,
  }
}
