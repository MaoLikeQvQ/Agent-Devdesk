import {
  mediaLimits, type MediaActivity, type MediaAsset, type MediaJob, type MediaScope,
  type MediaSession, type MediaSettings, type MediaSettingsChange,
} from '@agent-devdesk/contracts'
import { json, request, send } from '../../shared/api/client'
import { queryOptions } from '@tanstack/react-query'
import { messageBody } from '../session/drafts'
import { mediaText as t } from './zh-CN'

const path = '/api/media/'

export const mediaSettingsKey = ['media', 'settings']
export const mediaScopeKey = (scope: MediaScope) => ['media', scope.projectId, scope.runtimeId, scope.sessionId]
export const mediaSessionQuery = (scope: MediaScope) => queryOptions({
  queryKey: [...mediaScopeKey(scope), 'session'],
  queryFn: ({ signal }) => media.session(scope, signal),
  gcTime: 0, retry: false,
})

export const media = {
  settings: (signal: AbortSignal) => json<MediaSettings>(path + 'settings', { signal }),
  configure: (input: MediaSettingsChange) => send<MediaSettings>(path + 'settings', input, 'PUT'),
  activity: (scope: MediaScope, signal: AbortSignal) => json<MediaActivity>(path + 'activity', { method: 'POST', signal, body: JSON.stringify({ scope }) }),
  session: (scope: MediaScope, signal: AbortSignal) => json<MediaSession>(path + 'session', { method: 'POST', signal, body: JSON.stringify({ scope }) }),
  prefer: (scope: MediaScope, modelRef?: string) => send(path + 'prefer', { scope, modelRef }),
  action: (scope: MediaScope, id: string, action: 'confirm' | 'cancel') => send<MediaJob | { ok: true }>(path + action, { scope, id }),
  remove: (scope: MediaScope, id: string, kind: 'job' | 'upload') => send<{ ok: true }>(path + 'remove', { scope, id, kind }),
  async upload(scope: MediaScope, file: File) {
    if (!file.size || file.size > mediaLimits.bytes) throw new Error(t.fileLimit)
    const { attachments } = await messageBody({ text: '', files: [file] })
    return send<MediaAsset>(path + 'upload', { scope, ...attachments[0] })
  },
  async file(scope: MediaScope, id: string, signal: AbortSignal) {
    const response = await request(path + 'file', { method: 'POST', signal, body: JSON.stringify({ scope, id }) })
    if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) throw new Error(t.fileError)
    return response.blob()
  },
}
