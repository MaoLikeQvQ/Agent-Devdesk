import type { FileDiff } from '@agent-devdesk/contracts'
import type { CheckControl, CheckPlan } from '@agent-devdesk/contracts/engine/check-plans.js'
import type { EditAction, GitLayer, GitWorkspace, SessionEdits } from '@agent-devdesk/contracts/engine/session-edits.js'
import { query, segment, type Scope } from './transport'

export function sessionEdits({ read, write, raw }: Scope, sessionId: string, runtimeId?: string) {
  const base = '/sessions/' + segment(sessionId) + '/edits'
  async function plans(init: RequestInit): Promise<CheckPlan[]> {
    const response = await raw(base + '/plans' + query({ runtimeId }), { ...init, cache: 'no-store', redirect: 'error' })
    return response.json()
  }
  return {
    plans: (signal: AbortSignal) => plans({ signal }),
    control: (control: CheckControl) => plans({ method: 'POST', body: JSON.stringify(control) }),
    get: (signal: AbortSignal) => read<SessionEdits>(base, signal),
    gitView: (signal: AbortSignal) => read<{ workspace: GitWorkspace | null }>(base + '/git' + query({ runtimeId }), signal),
    gitDiff: (path: string, selection: Pick<GitWorkspace, 'branch' | 'head'> & { layer: GitLayer }, signal: AbortSignal) =>
      read<FileDiff>(base + '/git/diff' + query({ runtimeId, path, layer: selection.layer,
        branch: selection.branch ?? '', head: selection.head ?? '' }), signal),
    act: (action: EditAction) => write<SessionEdits>(base, action),
    diff: (path: string, runId: string | undefined, signal: AbortSignal) =>
      read<FileDiff>(base + '/diff' + query({ path, runId }), signal),
  }
}
