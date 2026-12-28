import type { EditAction, EditRun, SessionEdits, WorkspaceMode } from '@agent-devdesk/contracts/engine/session-edits.js'
import { Button, DropdownMenu, IconButton } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CircleStop, Ellipsis, GitBranch, GitFork, Play, Undo2 } from 'lucide-react'
import { memo, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { EngineProject } from '../../engine'
import { api } from '../../shared/api/client'
import { copy } from '../../shared/i18n/zh-CN'
import { ErrorBox, Modal } from '../../shared/ui/ui'
import { SessionAccessMode } from './access-mode'
import { ActivityDisclosure } from './activity-disclosure'
import { CommandTrace } from './command-trace'
import { useCheckPlans } from './check-plans'
import { editTimeline, type TimelineMessage } from './edit-timeline'
import { editCopy as t } from './session-edits-zh-CN'
import { ChangedFile, OpenDiff, sessionDiffKey } from './task-changes'
import './session-edits.css'

type Scope = { sessionId: string; project?: EngineProject }
export type EditHistory = ReadonlyMap<string, { workspace: Scope & { runs: EditRun[] }; changes: ReactNode }>
type Act = (action: EditAction) => void
type Request = NonNullable<SessionEdits['pending']>

function WorkspaceSelector({ value, act, disabled }: { value: WorkspaceMode; act: Act; disabled: boolean }) {
  const option = t.workspaceOptions[value]
  const Icon = value === 'shared' ? GitBranch : GitFork
  return <DropdownMenu.Root>
    <DropdownMenu.Trigger>
      <Button type="button" variant="ghost" disabled={disabled} className="composer-workspace"
        aria-label={t.workspace + ' · ' + option.title} title={option.title}>
        <Icon size={15} aria-hidden /><span>{option.label}</span>
      </Button>
    </DropdownMenu.Trigger>
    <DropdownMenu.Content align="start" side="top">
      <DropdownMenu.Label className="workspace-menu-label">{t.workspace}</DropdownMenu.Label>
      <DropdownMenu.RadioGroup value={value} onValueChange={workspaceMode => {
        if (!disabled && workspaceMode !== value && (workspaceMode === 'shared' || workspaceMode === 'isolated'))
          act({ action: 'workspace', workspaceMode })
      }}>
        {(['shared', 'isolated'] as const).map(mode => <DropdownMenu.RadioItem key={mode}
          value={mode} disabled={disabled} className="workspace-option" textValue={t.workspaceOptions[mode].title}>
          <span>{t.workspaceOptions[mode].title}<small>{t.workspaceOptions[mode].hint}</small></span>
        </DropdownMenu.RadioItem>)}
      </DropdownMenu.RadioGroup>
    </DropdownMenu.Content>
  </DropdownMenu.Root>
}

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
  const summary = run.files.length ? t.status[run.status] + t.count(run.files.length)
    : run.checks.length ? t.checks(run.checks.length, run.checks.filter(check => !check.success).length)
    : run.status === 'completed' ? t.workspaceRun : t.status[run.status]
  const label = <span>{summary}{run.branch && <> · <code>{run.branch}</code></>}
    {run.verification && <span data-verification={run.verification}> · {t.verification[run.verification]}</span>}</span>
  if (!run.files.length && !run.checks.length && !run.reason && !run.workers?.length) return <span className="edit-run">{label}</span>
  return <div className="edit-run">
    <ActivityDisclosure className="changed-files" autoOpen={!!run.files.length || !!run.workers?.length} label={label}>
      {run.reason && <p>{run.reason}</p>}
      {!!run.workers?.length && <ActivityDisclosure className="edit-workers" label={t.workers(run.workers.length)}>
        {run.workers.map((worker, i) => <p key={i}>
          <strong>{worker.name}</strong> · {t.workerStatus[worker.status]} · <code>{worker.paths.join('、')}</code>
        </p>)}
      </ActivityDisclosure>}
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

function StoppedTurn() {
  return <span className="turn-stopped" role="status"><CircleStop size={14} aria-hidden />{t.turnStopped}</span>
}

function EditSummary({ sessionId, project, data, latest, checkOnly, showStop, send, disabled, onConvert }: Scope & {
  data: SessionEdits; latest?: EditRun; checkOnly: boolean; showStop: boolean; send: (text: string) => void; disabled: boolean; onConvert: () => void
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
  const canResume = resume && data.workspaceMode !== 'isolated'
  if (!canConvert && !data.files.length && !showStop) return null
  return <div className="edit-summary">
    {!!data.files.length && <ActivityDisclosure className="changed-files" label={t.sessionDiff + t.count(data.files.length)}>
      {data.files.map(file => <ChangedFile key={file.path} file={file} workspace={{ sessionId, project }} />)}
    </ActivityDisclosure>}
    {(canConvert || showStop) && <div className="turn-actions">
      {showStop && <StoppedTurn />}
      {canResume ? <>
        <Button size="1" variant="soft" color="gray" disabled={disabled}
          onClick={() => send(checkOnly ? t.checkPrompt : t.resumePrompt)}>
          <Play size={12} aria-hidden />{checkOnly ? t.resumeChecks : t.resume}
        </Button>
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>
            <IconButton size="1" variant="ghost" color="gray" disabled={disabled} aria-label={t.moreActions}>
              <Ellipsis size={16} />
            </IconButton>
          </DropdownMenu.Trigger>
          <DropdownMenu.Content size="1" align="start">
            <DropdownMenu.Item disabled={disabled} onSelect={() => setConvert(true)}>
              <GitFork size={14} aria-hidden />{t.convert}
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      </> : canConvert && <Button size="1" color="gray" variant="ghost" disabled={disabled}
        onClick={() => setConvert(true)}>{t.convert}</Button>}
    </div>}
    {convert && <Modal title={t.convertTitle} onClose={() => setConvert(false)}>
      <p>{t.convertHint}</p>
      <div className="edit-actions">
        <Button variant="soft" color="gray" onClick={() => setConvert(false)}>{copy.cancel}</Button>
        <Button disabled={disabled || !canConvert} onClick={() => { setConvert(false); onConvert() }}>{t.convertAction}</Button>
      </div>
    </Modal>}
  </div>
}

type Options = Scope & {
  projectId?: string
  enabled: boolean
  stopped?: boolean
  busy: boolean
  blocked: boolean
  messages?: readonly TimelineMessage[]
  send: (text: string) => void
}

export function useSessionEdits({ sessionId, project, projectId, enabled, busy, blocked, messages, send, stopped }: Options) {
  const cache = useQueryClient()
  const client = useMemo(() => project ? project.session(sessionId).edits : api.engine.workspaceEdits(sessionId), [project, sessionId])
  const queryKey = ['session-edits', project?.id ?? projectId, project?.runtimeId, sessionId]
  const { data, error, refetch } = useQuery({
    queryKey, queryFn: ({ signal }) => client.get(signal), enabled, gcTime: 0, retry: false, refetchOnWindowFocus: true,
    refetchInterval: query => {
      const edits = query.state.data
      if (busy || edits?.pending || edits?.runs.some(run => run.status === 'running')) return 1000
      return edits?.runs.some(run => run.verification === 'current') ? 10000 : false
    },
  })
  const mutation = useMutation({
    mutationKey: queryKey,
    mutationFn: async (action: EditAction) => {
      const result = await client.act(action)
      if (action.action === 'workspace' && result.workspaceMode !== action.workspaceMode)
        throw new Error(t.workspaceUnavailable)
      return result
    }, retry: false,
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
  const { cards, attempts, shortcut, error: planError } = useCheckPlans({
    client, sessionId, projectId: project?.id ?? projectId, runtimeId: project?.runtimeId, enabled, busy,
    lastMessage: messages?.at(-1)?.id, isolated: data?.workspaceMode === 'isolated', syncing: !data || !!error || mutation.isPending,
  })
  const { groups, latest, checkOnly, stopShown } = useMemo(() =>
    editTimeline(messages ?? [], data?.runs ?? [], attempts), [messages, data?.runs, attempts])
  const showStop = !busy && !stopShown && (stopped || latest?.status === 'stopped')
  const history: EditHistory = useMemo(() => new Map(Array.from(new Set([...groups.keys(), ...cards.keys()]), id => {
    const runs = groups.get(id) ?? []
    return [id, {
      workspace: { sessionId, project, runs },
      changes: <>{cards.get(id)}{runs.map(run => <RunChanges key={run.id} sessionId={sessionId} project={project}
        run={run} disabled={disabled} act={act} />)}</>,
    }] as const
  })), [groups, cards, sessionId, project, disabled, act])
  return {
    history, planAttempts: attempts,
    workspaceMode: data && !error ? data.workspaceMode ?? 'shared' : undefined,
    live: latest?.status === 'running' ? { sessionId, project, runs: [latest] } : undefined,
    saving: mutation.isPending || (enabled && !busy && (!data || !!error)),
    accessControl: enabled && (data && !error
      ? <>
        <WorkspaceSelector value={data.workspaceMode ?? 'shared'} disabled={disabled || blocked} act={act} />
        <SessionAccessMode value={data.mode} disabled={disabled}
          onChange={mode => { if (mode !== data.mode) act({ action: 'mode', mode }) }} />
      </>
      : <Button variant="ghost" disabled className="composer-access-trigger">{error ? t.unavailable : t.loading}</Button>),
    summary: enabled && data ? <EditSummary key={latest?.id} sessionId={sessionId} project={project} showStop={showStop}
      data={data} latest={latest && !cards.has(latest.messageId) ? latest : undefined} checkOnly={checkOnly} disabled={disabled || blocked} send={send}
      onConvert={() => act({ action: 'workspace', workspaceMode: 'isolated' }, {
        // 切换会话会卸载当前监听器。原会话如已开始新一轮，也不追加旧请求。
        onSuccess: result => {
          if (!result.pending && result.runs.at(-1)?.id === latest?.id) send(t.convertPrompt)
        },
      })} /> : showStop && <StoppedTurn />,
    approval: enabled && <>
      {shortcut}
      {planError}
      <ErrorBox error={mutation.error ?? error} retry={() => { mutation.reset(); void refetch() }} />
      {data?.pending && !error && <Approval key={data.pending.id} request={data.pending} act={act} disabled={mutation.isPending} />}
    </>,
  }
}
