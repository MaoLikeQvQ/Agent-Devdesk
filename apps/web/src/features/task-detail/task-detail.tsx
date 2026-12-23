import { useQuery } from '@tanstack/react-query'
import { RequestChanges } from './request-changes'
import { WorkReview } from './work-review'
import { DeliveryDetails } from './delivery-details'
import { GoalVersion, Team } from './coordination'
import { PreviewControls } from '../previews/PreviewControls'
import { Button, Tabs } from '@radix-ui/themes'
import { Archive, ArrowLeft, CheckCheck, CheckCircle2, ChevronDown, ChevronRight, ClipboardList, CodeXml, GitBranch, GitMerge, Image, MessageSquare, Play, RotateCcw, Settings2, Square, TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../shared/api/client'
import { desktop } from '../../shared/platform/desktop'
import { useUi, type TaskTab } from '../workbench/workbench-state'
import { boardStatusLabel } from '../task-board/task-sections'
import { actionLabel, copy, date, displayCheck, displayRole } from '../../shared/i18n/zh-CN'
import { activeStatuses, isMerged, type Check, type Detail, type Project, type TaskAction } from '../../shared/api/types'
import { Code } from '../editor/task-code'
import { VerificationForm } from '../task-setup/forms'
import { useTask, useTaskAction } from '../../shared/api/tasks'
import { RunHistory } from '../session/run-history'
import { Plan } from './plan'
import { TaskReviewSummary } from './review-summary'
import { BoardStatusBadge, TaskPlan, TrashTaskButton } from '../task-board/task-card'
import { Empty, ErrorBox, Loading, LoadingLabel, Modal } from '../../shared/ui/ui'

const tabs = [
  { value: 'plan', label: copy.plan, icon: ClipboardList },
  { value: 'execution', label: copy.execution, icon: MessageSquare },
  { value: 'code', label: copy.code, icon: CodeXml },
  { value: 'acceptance', label: copy.acceptance, icon: CheckCheck },
  { value: 'archive', label: copy.archive, icon: Archive },
] as const

function TaskGoal({ goal }: { goal: string }) {
  const [open, setOpen] = useState(false)
  const preview = goal.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? ''
  return (
    <div className="task-intro">
      <Button
        type="button"
        variant="ghost"
        className="task-intro-toggle"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        <span className="task-intro-title">{copy.taskGoal}</span>
        {!open && preview && <span className="task-intro-preview">{preview}</span>}
        <span className="task-intro-action">{open ? copy.collapseGoal : copy.expandGoal}<ChevronDown size={14} /></span>
      </Button>
      {open && <div className="task-intro-body"><p>{goal}</p></div>}
    </div>
  )
}

function Meta({ items }: { items: [string, string | undefined][] }) {
  return <dl className="metadata">{items.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value ? <code>{value}</code> : copy.unavailable}</dd></div>)}</dl>
}

function Screenshot({ path }: { path: string }) {
  const [result, setResult] = useState<{ url: string } | { error: string }>()
  useEffect(() => {
    const abort = new AbortController()
    let object: string | undefined
    void api.evidence(path, abort.signal).then((blob) => {
      if (abort.signal.aborted) return
      object = URL.createObjectURL(blob)
      setResult({ url: object })
    }).catch(() => { if (!abort.signal.aborted) setResult({ error: copy.screenshotError }) })
    return () => {
      abort.abort()
      if (object) URL.revokeObjectURL(object)
    }
  }, [path])
  if (!result) return <Loading />
  if ('error' in result) return <ErrorBox error={result.error} />
  return <img className="evidence-image" src={result.url} alt={copy.screenshotAlt} />
}

function CheckCard({ check, task }: { check: Check; task: Detail['task'] }) {
  const [show, setShow] = useState(false)
  const approved = task.mergeApproval?.verificationId === check.verificationId && task.mergeSha === check.sha && !!task.mergeSha && !!task.mergeApproval
  const matching = !!check.sha && check.sha === task.candidateSha && !!task.verificationId && check.verificationId === task.verificationId && check.revision === task.revision
  const evidenceLabel = task.mergeSha && matching && !approved ? copy.mergedEvidence : copy.currentEvidence
  return <article className="check-card">
    <div className="check-heading">
      <div className={'check-icon ' + (check.success ? 'is-pass' : 'is-fail')}>
        {check.success ? <CheckCircle2 size={20} /> : <TriangleAlert size={20} />}
      </div>
      <div>
        <h3>{check.name || displayCheck(check.kind)}</h3>
        <div className="heading-meta">
          <span>{displayCheck(check.kind)}</span><span>{check.success ? copy.checkPassed : copy.checkFailed}</span>
          {check.sha && <span>{approved ? copy.approvedEvidence : matching ? evidenceLabel : copy.staleCheck}</span>}
        </div>
      </div>
      {check.screenshot && <Button variant="ghost" className="button button-small screenshot-toggle" aria-expanded={show} onClick={() => setShow((value) => !value)}><Image size={16} />{show ? copy.close : copy.previewScreenshot}</Button>}
    </div>
    <div className="check-body">
      {check.sha && <Meta items={[[copy.checkVersion, check.sha]]} />}
      {check.delivery ? <DeliveryDetails version={check.delivery} checkId={check.id} /> : check.output && <pre>{check.output}</pre>}
      {show && check.screenshot && <Screenshot key={check.screenshot} path={check.screenshot} />}
    </div>
  </article>
}

function Acceptance({ detail }: { detail: Detail }) {
  const { task, checks } = detail
  const hasConfiguration = task.testCommand || task.previewCommand || task.browserSteps?.length
  const editable = !(task.plan && !task.plan.integration && task.status === 'ready') && !!hasConfiguration && !activeStatuses.includes(task.status) && !isMerged(task)
  const [showConfig, setShowConfig] = useState(false)
  return <section className="panel">
    <div className="panel-heading"><h2><CheckCheck size={18} />{copy.checkResults}</h2>
      <RequestChanges detail={detail} source="workbench" />
      {editable && <Button variant="ghost" className="button button-small" onClick={() => setShowConfig(true)}><Settings2 size={15} />{copy.advancedCheckSetup}</Button>}
    </div>
    {editable && showConfig && <VerificationForm task={task} close={() => setShowConfig(false)} />}
    {task.candidateSha && <div className="context-line"><span>{copy.latestCandidate}</span><code>{task.candidateSha}</code></div>}
    {checks.length ? <div className="checks">{[...checks].reverse().map((check) => <CheckCard key={check.id} check={check} task={task} />)}</div>
      : <Empty icon={<CheckCheck size={24} />} title={copy.noChecks} />}
  </section>
}

function ArchiveView({ detail, project }: { detail: Detail; project?: Project }) {
  const { task } = detail
  return <section className="panel">
    <div className="panel-heading"><h2><Archive size={18} />{copy.archiveTitle}</h2></div>
    <div className="archive-content">
      <Meta items={[
        [copy.branch, task.targetBranch ?? project?.branch], [copy.changeId, task.changeId], [copy.archivePath, task.archivePath],
        [copy.baseCommit, task.baseSha], [copy.candidateCommit, task.candidateSha], [copy.finalCommit, task.mergeSha]
      ]} />
      {!task.archivePath && !task.mergeSha && <p className="muted">{copy.noArchive}</p>}
    </div>
  </section>
}

export function TaskDetails({ id, project, initialTab = 'plan', onBack, onOpenSession }: {
  id: string
  project?: Project
  initialTab?: TaskTab
  onBack: () => void
  onOpenSession?: () => void
}) {
  const [tab, setTab] = useState(initialTab)
  const [confirm, setConfirm] = useState<{ name: 'approve' | 'merge' | 'refresh'; goalVersion: number; revision: number; candidateSha?: string; verificationId?: string; targetSha?: string }>()
  const detail = useTask(id)
  const openTask = useUi(state => state.openTask)
  const action = useTaskAction(id, (name) => {
    setConfirm(undefined)
    if (name === 'plan' || name === 'approve' || name === 'resume') setTab('execution')
    if (name === 'verify' || name === 'refresh' || name === 'repair') setTab('acceptance')
    if (name === 'merge') setTab('archive')
  })

  const data = detail.data
  const task = data?.task
  const member = task?.plan && !task.plan.integration
  const active = task && (activeStatuses.includes(task.status) || !!data?.deliveryStage)
  const delivery = useQuery({
    queryKey: ['delivery', id, task?.candidateSha, task?.updatedAt],
    queryFn: ({ signal }) => api.delivery(id, signal),
    enabled: !!task?.candidateSha && !!task.archivePath && !active && !isMerged(task),
    refetchInterval: 10000, retry: false,
  })
  const targetUnavailable = delivery.isError || !delivery.data || delivery.data.candidateSha !== task?.candidateSha
  const moved = !targetUnavailable && !!delivery.data?.moved
  const currentRun = data?.runs.findLast((run) => !run.endedAt && run.status === 'running')
  const buttons: { name: TaskAction; primary: boolean; label?: string }[] = []
  if (task?.status === 'draft') buttons.push({ name: 'plan', primary: true })
  if (task?.status === 'review' && !task.plan?.waiting) {
    if (!task.plan) buttons.push({ name: 'plan', primary: false, label: copy.regeneratePlan })
    buttons.push({ name: 'approve', primary: true })
  }
  if (active && task.status !== 'cancelling') buttons.push({ name: 'cancel', primary: false })
  const mergedRetry = task?.mergeSha && (task.status === 'failed' || task.status === 'interrupted')
  if (mergedRetry || (task?.status === 'delivered' && task.mergeSha && task.archivePath)) {
    buttons.push(data?.rechecking ? { name: 'cancel', primary: false } : { name: 'verify', primary: !!mergedRetry, label: copy.recheckMerged })
  }
  if (!active && !member && task?.status === 'ready' && !task.mergeSha) {
    buttons.push({ name: 'verify', primary: false })
    if (!moved && (!task.deliveryPolicy || (task.verificationId && task.candidateSha))) buttons.push({ name: 'merge', primary: true })
  }
  if (!member && moved && !active && task && !isMerged(task)) buttons.push({ name: 'refresh', primary: true })
  if (!active && !mergedRetry && (task?.status === 'failed' || task?.status === 'interrupted')) {
    if (task.archivePath) buttons.push({ name: 'verify', primary: !moved && task.resumeAt === 'verify' })
    if (task.archivePath && task.resumeAt !== 'implement') buttons.push({ name: 'repair', primary: false })
    if (task.resumeAt && (!task.archivePath || task.resumeAt !== 'verify')) buttons.push({ name: 'resume', primary: true })
  }
  const confirmAction = (name: TaskAction) => {
    if (action.isPending) return
    if (!task) return
    if (name === 'approve' || name === 'merge' || name === 'refresh') {
      action.reset()
      setConfirm({
        name, goalVersion: task.goalVersion ?? 1, revision: task.revision, candidateSha: task.candidateSha,
        targetSha: delivery.data?.targetSha, verificationId: name === 'merge' && task.deliveryPolicy ? task.verificationId : undefined,
      })
    } else action.mutate({ name, goalVersion: task.goalVersion ?? 1, candidateSha: task.candidateSha })
  }
  const revision = data?.proposal?.revision ?? task?.revision
  const confirmationChanged = !!confirm && (confirm.goalVersion !== (task?.goalVersion ?? 1) ||
    confirm.revision !== task?.revision || confirm.candidateSha !== task?.candidateSha ||
    (confirm.name === 'merge' && task?.deliveryPolicy && confirm.verificationId !== task.verificationId) ||
    (confirm.name !== 'approve' && (targetUnavailable || confirm.targetSha !== delivery.data?.targetSha)) ||
    !buttons.some(button => button.name === confirm.name))

  return <div className="page detail-page">
    <div className="back-row" data-tauri-drag-region={desktop.dragRegion}>
      <Button variant="ghost" className="button button-ghost" autoFocus onClick={onBack}><ArrowLeft size={16} />{onOpenSession ? copy.backToBoard : copy.close}</Button>
      {task && <BoardStatusBadge task={{ ...task, planBlockers: data?.planBlockers }} awaitingAnswer={!!data?.question} />}
      {onOpenSession && <Button type="button" variant="ghost" className="detail-session" onClick={onOpenSession}><MessageSquare size={15} />{copy.openTaskSession}</Button>}
    </div>
    {detail.isPending && <Loading />}
    <ErrorBox error={detail.error} retry={() => void detail.refetch()} />
    {data && task && <>
      <div className="page-heading task-heading">
        <div><h1>{task.title}</h1><div className="heading-meta">
          {project && <span><GitBranch size={14} />{project.name}{(task.targetBranch || project.branch) && ' / ' + (task.targetBranch || project.branch)}</span>}
          <TaskPlan plan={task.plan} />
          {task.deliveryPolicy && <span>{member ? copy.planDelivery : copy.approvalMode[task.deliveryPolicy.approval]}</span>}
          {task.plan?.deliveredIn && <span>{copy.planIntegrated} · {task.plan.deliveredIn.slice(0, 8)}</span>}
          {task.verification && <span>{copy.verificationMode[task.verification]}</span>}
          {currentRun && <span>{copy.taskRole} {displayRole(currentRun.role)}</span>}
          <span>{copy.updated} {date(task.updatedAt)}</span>
        </div></div>
        <div className="grouper task-actions">
          {buttons.map(({ name, primary, label }) => {
            const Icon = name === 'merge' ? GitMerge : name === 'cancel' ? Square : name === 'verify' || name === 'resume' ? RotateCcw : name === 'approve' ? CheckCheck : Play
            return <Button variant="ghost" type="button" key={name} className={['button', primary ? 'button-primary' : '', name === 'cancel' ? 'button-danger' : ''].join(' ')}
              disabled={action.isPending || (name === 'approve' && revision === undefined) ||
                ((name === 'merge' || name === 'refresh') && targetUnavailable)} onClick={() => confirmAction(name)}>
              <Icon size={16} />{label ?? actionLabel[name]}
            </Button>
          })}
          <WorkReview key={[task.id, task.goalVersion, task.status].join('/')} projectId={task.projectId}
            review={api.engine.workspaceKnowledge(task.projectId).review} taskId={task.id}
            goalRevision={task.goalVersion ?? 1} finished={task.status === 'delivered' || task.status === 'failed'} />
          <TrashTaskButton id={task.id} disabled={action.isPending} />
        </div>
      </div>
      {!!data.planBlockers?.length && <section className="plan-blockers">
        <h2>{copy.planNeedsAction}</h2>
        {data.planBlockers.map(blocker => <Button key={blocker.id} type="button" variant="ghost"
          onClick={() => openTask(blocker.id, 'execution')}>
          <span>{blocker.title} · {blocker.key}</span>
          <span>{boardStatusLabel[blocker.reason]}<ChevronRight size={14} aria-hidden="true" /></span>
        </Button>)}
      </section>}
      {data.deliveryStage && <p role="status">{copy.deliveryStage[data.deliveryStage]}</p>}
      {!active && ['ready', 'failed', 'interrupted'].includes(task.status) && <TaskReviewSummary detail={data}
        target={targetUnavailable ? undefined : delivery.data?.targetSha} moved={moved} openChecks={() => setTab('acceptance')} />}
      {task.goal && <TaskGoal key={task.id} goal={task.goal} />}
      <GoalVersion task={task} />
      <div className="task-previews"><PreviewControls projectId={task.projectId} task={task} /></div>
      <ErrorBox error={delivery.error} retry={() => void delivery.refetch()} />
      {mergedRetry && <div className="context-line"><span>{copy.mergedPending}</span><code>{task.mergeSha}</code></div>}
      <ErrorBox error={task.error} />
      {!confirm && <ErrorBox error={action.error} />}
      <Tabs.Root value={tab} onValueChange={(value) => setTab(value as TaskTab)}>
        <Tabs.List className="detail-tabs" aria-label={copy.taskSections}>
          {tabs.map(({ value, label, icon: Icon }) =>
            <Tabs.Trigger value={value} key={value}><Icon size={15} />{label}</Tabs.Trigger>
          )}
        </Tabs.List>
        <Tabs.Content value="plan" className="task-tab"><Plan key={task.goalVersion ?? 1} detail={data} /></Tabs.Content>
        <Tabs.Content value="execution" className="task-tab"><Team task={task} results={data.workerResults} expanded /><RunHistory detail={data} /></Tabs.Content>
        <Tabs.Content value="code" className="task-tab"><Code task={task} projectPath={project?.path} /></Tabs.Content>
        <Tabs.Content value="acceptance" className="task-tab"><Acceptance key={task.goalVersion ?? 1} detail={data} /></Tabs.Content>
        <Tabs.Content value="archive" className="task-tab"><ArchiveView detail={data} project={project} /></Tabs.Content>
      </Tabs.Root>
    </>}
    {confirm && task && <Modal title={confirm.name === 'approve' ? copy.approveTitle : confirm.name === 'merge' ? copy.mergeTitle : actionLabel.refresh} onClose={() => { if (!action.isPending) setConfirm(undefined) }}>
      <div className="form-stack">
        <p className="muted">{confirm.name === 'approve' ? (task.deliveryPolicy?.approval === 'auto' && task.targetBranch ? copy.renewAutoApproval(task.targetBranch) : copy.approveHelp) : confirm.name === 'merge' ? (task.deliveryPolicy ? copy.mergeRecheckHelp : copy.mergeHelp) : copy.newBase}</p>
        <Meta items={confirm.name === 'approve' ? [[copy.proposalFiles, copy.planVersion(confirm.revision)]]
          : [[copy.branch, task.targetBranch ?? project?.branch], [copy.targetSha, confirm.targetSha], [copy.candidateCommit, confirm.candidateSha], [copy.archivePath, task.archivePath]]} />
        {confirm.verificationId && <Meta items={[[copy.verificationBatch, confirm.verificationId]]} />}
        <ErrorBox error={action.error ?? ((confirmationChanged) && copy.reviewChanged)} />
        <div className="dialog-actions">
          <Button variant="ghost" className="button" disabled={action.isPending} onClick={() => setConfirm(undefined)}>{copy.cancel}</Button>
          <Button variant="ghost" className="button button-primary" disabled={action.isPending || confirmationChanged} onClick={() => action.mutate(confirm)}>
            <LoadingLabel pending={action.isPending}>{confirm.name === 'approve' ? copy.approveConfirm : confirm.name === 'merge' ? copy.mergeConfirm : actionLabel.refresh}</LoadingLabel>
          </Button>
        </div>
      </div>
    </Modal>}
  </div>
}


