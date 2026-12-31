import { Button } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { memo } from 'react'
import type { Attachment, ReplyActivity } from '@agent-devdesk/contracts/engine/contracts.js'
import { imageMimeTypes } from '@agent-devdesk/contracts/engine/chat.js'
import type { EngineProject } from '../../../engine'
import { copy } from '../../../shared/i18n/zh-CN'
import { ImagePreview } from '../../session/attachments'
import { InlineMedia } from '../../media/inline-media'
import { ActivityDisclosure, ThinkingLabel } from '../../session/activity-disclosure'
import { SessionActivity } from '../../session/session-trace'
import { traceCopy } from '../../session/trace-zh-CN'
import { chat } from './zh-CN'

export const ReplyLog = memo(function ReplyLog({ project, activity, writing }: {
  project: EngineProject; activity: Omit<ReplyActivity, 'message'>; writing?: boolean
}) {
  const { status, events, thinkingLevel } = activity
  const latest = status !== 'running' ? status : writing ? 'text' : events.at(-1)?.kind ?? 'started'
  const entries = events.flatMap(event => event.trace ? [event.trace] : [])
  const running = status === 'running'
  const thinking = latest === 'started' || latest === 'tool_end' || latest === 'model_recovered'
  const text = thinking ? copy.discussionBusy.chat : chat.progress[latest]
  // Once the first paragraph is saved, live tools are displayed below it.
  // Filtering those tools out of this log must not re-activate an old text event.
  const positioned = running && !!activity.firstMessageId
  const label = positioned ? <span>{copy.activityHistory}</span>
    : running ? <ThinkingLabel>{text}</ThinkingLabel> : <span>{text}</span>
  const log = <ActivityDisclosure className="runtime-reply-log" label={label} autoOpen={!positioned && running && entries.length > 0 && latest !== 'text'}>
    <SessionActivity entries={entries} live={running} />
    <div className="reply-meta">{copy.thinking} · {thinkingLevel ? copy.thinkingLevels[thinkingLevel] : chat.unknown}</div>
    <ol>
      {events.map((event, i) => !event.trace && <li key={i}>
        {chat.progress[event.kind]}
        {event.tool && ' · ' + chat.tools[event.tool]}
        {event.kind === 'tool_start' && ' · ' + traceCopy.missing}
        {event.reason && ' · ' + chat.reasons[event.reason]}
      </li>)}
    </ol>
  </ActivityDisclosure>
  return <>
    {log}
    <InlineMedia scope={{ projectId: project.id, runtimeId: project.runtimeId, sessionId: activity.sessionId }}
      entries={entries} live={running} />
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
