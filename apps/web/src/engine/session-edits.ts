import type { FileDiff } from '@agent-devdesk/contracts'
import type { EditAction, SessionEdits } from '@agent-devdesk/contracts/engine/session-edits.js'
import { query, segment, type Scope } from './transport'

export function sessionEdits({ read, write }: Pick<Scope, 'read' | 'write'>, sessionId: string) {
  const base = '/sessions/' + segment(sessionId) + '/edits'
  return {
    get: (signal: AbortSignal) => read<SessionEdits>(base, signal),
    act: (action: EditAction) => write<SessionEdits>(base, action),
    diff: (path: string, runId: string | undefined, signal: AbortSignal) =>
      read<FileDiff>(base + '/diff' + query({ path, runId }), signal),
  }
}
