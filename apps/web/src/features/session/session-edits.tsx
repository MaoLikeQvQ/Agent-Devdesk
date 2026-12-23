import type { EditAction, EditRun, SessionEdits } from '@agent-devdesk/contracts/engine/session-edits.js'
import { Button, IconButton } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Undo2 } from 'lucide-react'
import { memo, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { EngineProject } from '../../engine'
import { api } from '../../shared/api/client'
import { copy } from '../../shared/i18n/zh-CN'
import { ErrorBox, Modal } from '../../shared/ui/ui'
import { SessionAccessMode } from './access-mode'
import { ActivityDisclosure } from './activity-disclosure'
import { CommandTrace } from './command-trace'
import { editTimeline, type TimelineMessage } from './edit-timeline'
import { editCopy as t } from './session-edits-zh-CN'
import { ChangedFile, OpenDiff, sessionDiffKey } from './task-changes'
import './session-edits.css'

type Scope = { sessionId: string; project?: EngineProject }
export type EditHistory = ReadonlyMap<string, { workspace: Scope & { runs: EditRun[] }; changes: ReactNode }>
type Act = (action: EditAction) => void
type Request = NonNullable<SessionEdits['pending']>

function Approval({ request, act, disabled }: { request: Request; act: Act; disabled: boolean }) {
  const { id, kind, preview } = request
  return <section className="edit-request" aria-label={t.request[kind]}>
    <div className="edit-request-content">
      <strong role="status">{t.request[kind]}</strong>
      <code>{request.command ?? request.path}</code>
      {request.reason && <p>{request.reason}</p>}
      {kind === 'command' && !request.command?.startsWith('git ') && <p>{t.commandRisk}</p>}
      {preview && <ActivityDisclosure label={t.preview} autoOpen className="edit-preview">
        {preview.truncated && <small>{copy.candidateDiffTruncated}</small>}
        <pre tabIndex={0}>{preview.diff}</pre>
      </ActivityDisclosure>}
    </div>
    <div className="edit-actions">
      <Button size="1" variant="soft" color="gray" disabled={disabled} onClick={() => act({ action: 'decide', id, allow: false })}>{t.deny}</Button>
      <Button size="1" disabled={disabled} onClick={() => act({ action: 'decide', id, allow: true })}>{t.permit}</Button>
    </div>
  </section>
}

const RunChanges = memo(function RunChanges({ sessionId, project, run, disabled, act }: Scope & {
  run: EditRun; disabled: boolean; act: Act
}) {
  const [undo, setUndo] = useState<{ path?: string }>()
  const workspace = { sessionId, project, runId: run.id }
  const active = run.files.filter(file => !file.undone)
  const targets = undo?.path ? active.filter(file => file.path === undo.path) : active
  const label = !run.files.length && run.checks.length
    ? t.checks(run.checks.length, run.checks.filter(check => !check.success).length)
    : t.status[run.status] + (run.files.length ? t.count(run.files.length) : '')
  if (!run.files.length && !run.checks.length && !run.reason) return <span className="edit-run">{label}</span>
  return <div className="edit-run">
    <ActivityDisclosure className="changed-files" autoOpen={!!run.files.length} label={label}>
      {run.reason && <p>{run.reason}</p>}
      {run.files.map(file => <div className="edit-file" key={file.path}>
        <ChangedFile workspace={workspace} file={file} />
        {file.undone ? <small>{t.undone}</small> :
          <IconButton size="1" variant="ghost" color="gray" aria-label={t.undoFile(file.path)} title={t.undoFile(file.path)}
            disabled={disabled} onClick={() => setUndo({ path: file.path })}><Undo2 size={14} /></IconButton>}
      </div>)}
      {run.checks.map((check, i) => check.traceId ? <CommandTrace key={check.traceId} item={{
        id: check.traceId, kind: 'tool', name: 'run_check', hasLocalCommand: true,
        exitCode: check.exitCode, status: check.success ? 'completed' : 'failed',
      }} /> : <div key={i} className="edit-check">
        <code>{check.command}</code><span data-success={check.success}>{check.success ? t.passed : t.check(check.exitCode)}</span>
      </div>)}
      {active.length > 0 && <Button size="1" variant="ghost" color="gray" disabled={disabled}
        onClick={() => setUndo({})}><Undo2 size={13} />{t.undo}</Button>}
    </ActivityDisclosure>
    {undo && !!targets.length && <Modal title={t.undoTitle} onClose={() => setUndo(undefined)}>
      <p>{t.undoHint}</p>
      <ul className="undo-targets">{targets.map(file => <li key={file.path}><code>{file.path}</code></li>)}</ul>
      <div className="edit-actions">
        <Button variant="soft" color="gray" onClick={() => setUndo(undefined)}>{copy.cancel}</Button>
        <Button color="red" disabled={disabled} onClick={() => {
          setUndo(undefined)
          act({ action: 'undo', runId: run.id, ...undo })
        }}>{t.confirm}</Button>
      </div>
    </Modal>}
  </div>
})

function EditSummary({ sessionId, project, data, latest, checkOnly, send, disabled }: Scope & {
  data: SessionEdits; latest?: EditRun; checkOnly: boolean; send: (text: string) => void; disabled: boolean
}) {
  const [convert, setConvert] = useState(false)
  const diff = useContext(OpenDiff)
  useEffect(() => {
    const file = diff?.file
    if (file && 'sessionId' in file.source && file.source.sessionId === sessionId && !file.source.runId &&
      !data.files.some(change => change.path === file.path)) diff.open(undefined)
  }, [data.files, diff, sessionId])
  const resume = latest && ['stopped', 'failed', 'interrupted'].includes(latest.status)
  const canConvert = latest && latest.status !== 'proposed' && latest.status !== 'running' &&
    (resume || latest.files.some(file => !file.undone))
  if (!canConvert && !data.files.length) return null
  return <div className="edit-summary">
    {!!data.files.length && <ActivityDisclosure className="changed-files" label={t.sessionDiff + t.count(data.files.length)}>
      {data.files.map(file => <ChangedFile key={file.path} file={file} workspace={{ sessionId, project }} />)}
    </ActivityDisclosure>}
    {canConvert && <div className="edit-actions">
      {resume && <Button size="1" variant="soft" disabled={disabled} onClick={() => send(checkOnly ? t.checkPrompt : t.resumePrompt)}>{checkOnly ? t.resumeChecks : t.resume}</Button>}
      <Button size="1" color="gray" variant="ghost" disabled={disabled} onClick={() => setConvert(true)}>{t.convert}</Button>
    </div>}
    {convert && <Modal title={t.convertTitle} onClose={() => setConvert(false)}>
      <p>{t.convertHint}</p>
      <div className="edit-actions">
        <Button variant="soft" color="gray" onClick={() => setConvert(false)}>{copy.cancel}</Button>
        <Button disabled={disabled || !canConvert} onClick={() => { setConvert(false); send(t.convertPrompt) }}>{t.convertAction}</Button>
      </div>
    </Modal>}
  </div>
}

type Options = Scope & {
  enabled: boolean
  busy: boolean
  blocked: boolean
  messages?: readonly TimelineMessage[]
  send: (text: string) => void
}

export function useSessionEdits({ sessionId, project, enabled, busy, blocked, messages, send }: Options) {
  const cache = useQueryClient()
  const client = project ? project.session(sessionId).edits : api.engine.workspaceEdits(sessionId)
  const queryKey = ['session-edits', project?.id, project?.runtimeId, sessionId]
  const { data, error, refetch } = useQuery({
    queryKey, queryFn: ({ signal }) => client.get(signal), enabled, gcTime: 0, retry: false,
    refetchInterval: query => busy || query.state.data?.pending || query.state.data?.runs.some(run => run.status === 'running') ? 1000 : false,
  })
  const mutation = useMutation({
    mutationFn: client.act, retry: false,
    onSuccess: async result => {
      // 已在途的旧轮询结果不能覆盖刚刚作出的授权决定。
      await cache.cancelQueries({ queryKey })
      cache.setQueryData(queryKey, result)
    },
    onError: () => void refetch(),
  })
  const { mutate: act } = mutation
  useEffect(() => {
    if (enabled) void refetch()
  }, [enabled, busy, messages?.length, refetch])
  useEffect(() => {
    if (data) void cache.invalidateQueries({ queryKey: sessionDiffKey(sessionId, project) })
  }, [cache, data?.runs, data?.files, sessionId, project])

  const disabled = busy || mutation.isPending || !!error || !!data?.pending || !!data?.runs.some(run => run.status === 'running')
  const { groups, latest, checkOnly } = useMemo(() => editTimeline(messages ?? [], data?.runs ?? []), [messages, data?.runs])
  const history: EditHistory = useMemo(() => new Map(Array.from(groups, ([id, runs]) => [
    id, {
      workspace: { sessionId, project, runs },
      changes: runs.map(run => <RunChanges key={run.id} sessionId={sessionId} project={project}
        run={run} disabled={disabled} act={act} />),
    },
  ])), [groups, sessionId, project, disabled, act])
  return {
    history,
    live: latest?.status === 'running' ? { sessionId, project, runs: [latest] } : undefined,
    saving: mutation.isPending,
    accessControl: enabled && (data && !error
      ? <SessionAccessMode value={data.mode} disabled={disabled}
        onChange={mode => { if (mode !== data.mode) act({ action: 'mode', mode }) }} />
      : <Button variant="ghost" disabled className="composer-access-trigger">{error ? t.unavailable : t.loading}</Button>),
    summary: enabled && data && <EditSummary sessionId={sessionId} project={project}
      data={data} latest={latest} checkOnly={checkOnly} disabled={disabled || blocked} send={send} />,
    approval: enabled && <>
      <ErrorBox error={mutation.error ?? error} retry={() => { mutation.reset(); void refetch() }} />
      {data?.pending && !error && <Approval key={data.pending.id} request={data.pending} act={act} disabled={mutation.isPending} />}
    </>,
  }
}
