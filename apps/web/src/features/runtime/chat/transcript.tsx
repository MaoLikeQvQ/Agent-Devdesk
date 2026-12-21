import { Button } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { memo } from 'react'
import type { Attachment, ReplyActivity } from '@agent-devdesk/contracts/engine/contracts.js'
import { imageMimeTypes } from '@agent-devdesk/contracts/engine/chat.js'
import type { EngineProject } from '../../../engine'
import { copy } from '../../../shared/i18n/zh-CN'
import { ImagePreview } from '../../session/attachments'
import { SessionActivity } from '../../session/session-trace'
import { chat } from './zh-CN'

export const ReplyLog = memo(function ReplyLog({ activity }: { activity: Omit<ReplyActivity, 'message'> }) {
  const { status, events, thinkingLevel } = activity
  const latest = status === 'running' ? events.at(-1)?.kind ?? 'started' : status
  const entries = events.flatMap(event => event.trace ? [event.trace] : [])
  return <>
    <details className="runtime-reply-log">
      <summary>{copy.thinking} · {thinkingLevel ? copy.thinkingLevels[thinkingLevel] : chat.unknown}
        {!(status === 'running' && events.at(-1)?.trace) && ' · ' + chat.progress[latest]}</summary>
      <ol>
        {events.map((event, i) => !event.trace && <li key={i}>
          {chat.progress[event.kind]}
          {event.tool && ' · ' + chat.tools[event.tool]}
          {event.reason && ' · ' + chat.reasons[event.reason]}
        </li>)}
      </ol>
    </details>
    <SessionActivity entries={entries} live={status === 'running'} />
  </>
})

export function AttachmentItem({ project, file }: { project: EngineProject; file: Attachment }) {
  const image = imageMimeTypes.includes(file.mimeType)
  const query = useQuery({
    queryKey: ['engine-attachment', project.id, project.runtimeId, file.sessionId, file.id],
    enabled: image,
    retry: false,
    staleTime: Infinity,
    gcTime: 30000,
    queryFn: async ({ signal }) => {
      const response = await project.session(file.sessionId).attachment(file.id, signal)
      return response.blob()
    },
  })
  async function open() {
    const { data } = await query.refetch()
    if (!data || image) return
    const link = document.createElement('a')
    link.href = URL.createObjectURL(data)
    link.download = file.name
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(link.href), 30000)
  }
  if (image && query.data) return <ImagePreview blob={query.data} name={file.name} />
  return <Button type="button" variant="soft" size="1" loading={query.isFetching} onClick={() => void open()}>
    {query.isError && copy.retry + ' · '}{file.name}
  </Button>
}
