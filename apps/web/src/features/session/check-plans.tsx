import type { CheckAttempt, CheckControl, CheckPlan, CheckStep } from '@agent-devdesk/contracts/engine/check-plans.js'
import { Button } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUpToLine, ListChecks, SquareTerminal } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type Ref } from 'react'
import type { sessionEdits } from '../../engine/session-edits'
import { ActivityDisclosure } from './activity-disclosure'
import { CommandTrace } from './command-trace'
import { checkPlanKey, checkSummary, checkTimeline, currentPlans, foregroundPlan, planNotice, retryReason, stepReason } from './check-plan-model'
import { attemptTime, checkCopy as t } from './check-plans-zh-CN'
import { editCopy } from './session-edits-zh-CN'
import './check-plans.css'

type Client = ReturnType<typeof sessionEdits>
type PlanKey = ReturnType<typeof checkPlanKey>
type Action = (action: CheckControl['action'], step?: string) => void

function Attempt({ attempt, now, test }: { attempt: CheckAttempt; now?: number; test: boolean }) {
  const { state, validity, reason, startedAt, lastProgressAt, endedAt } = attempt
  const live = state === 'running' || state === 'starting'
  const label = <><SquareTerminal size={14} aria-hidden /><span>
    {t.attempt(attempt.sequence)} · {t.state[state]} · {attemptTime(attempt, now)}
    {!live && <> · <span data-validity={validity}>{t.validity[validity]}</span></>}
    {reason && <> · {t.reason[reason]}</>} · {t.local}
  </span></>
  return <CommandTrace attemptId={attempt.id} live={live} label={label}>
    <div className="check-evidence">
      <div>{t.identity} <code>{attempt.id}</code></div>
      {[[t.started, startedAt], [t.progressAt, lastProgressAt], [t.ended, endedAt]].map(([name, time]) =>
        typeof time === 'number' && <span key={name}>{name} {new Date(time).toLocaleString('zh-CN')}</span>)}
      {!live && <span>{t.exit(attempt.exitCode)}</span>}
      {test && !live && <span>{t.tests(attempt.tests)}</span>}
    </div>
  </CommandTrace>
}

function Step({ plan, step, now, disabled, act }: {
  plan: CheckPlan; step: CheckStep; now?: number; disabled: boolean; act: Action
}) {
  const { state, dependsOn, attempts } = step
  const reason = stepReason(plan, step)
  const approval = state === 'approval' && plan.intent === 'active'
  const showRetry = step.retryable || ['failed', 'timeout', 'interrupted', 'stopped', 'notRun', 'unconfirmed'].includes(state)
  const locked = showRetry && retryReason(plan, step)
  return <li className="check-step">
    <div className="check-row">
      <strong>{step.key} · {t.kind[step.kind]}</strong>
      <span data-check-state={state}>{t.state[state]}</span>
      {reason && <span>{reason}</span>}
    </div>
    <div className="check-dependencies">{dependsOn.length ? t.dependency + dependsOn.map(key => {
      const parent = plan.steps.find(item => item.key === key)
      return parent ? `${key}（${t.state[parent.state]}）` : key
    }).join('、') : t.independent}</div>
    {attempts.map(attempt => <Attempt key={attempt.id} attempt={attempt} test={step.kind === 'test'} now={now} />)}
    {approval ? <div className="check-approval">
      <div role="status">{t.approval(t.kind[step.kind])}</div>
      {step.kind !== 'status' && step.kind !== 'diff' && <div>{editCopy.commandRisk}</div>}
      <div className="check-row">
        <Button type="button" size="1" variant="soft" color="gray" disabled={disabled} onClick={() => act('deny', step.key)}>{editCopy.deny}</Button>
        <Button type="button" size="1" disabled={disabled} onClick={() => act('approve', step.key)}>{editCopy.permit}</Button>
      </div>
    </div> : showRetry && <div className="check-row">
      <Button type="button" size="1" variant="soft" disabled={disabled || !!locked} title={locked || undefined}
        onClick={() => act('retry', step.key)}>{t.retry} {step.key}</Button>
      {locked && locked !== reason && <small>{locked}</small>}
    </div>}
  </li>
}

// Keep the controls in the original message. The composer only links to that
// instance when the user has scrolled away, never starting another request.
function PlanShortcut({ plan, trigger }: { plan: CheckPlan; trigger: HTMLButtonElement }) {
  const [visible, setVisible] = useState(true)
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting))
    observer.observe(trigger)
    return () => observer.disconnect()
  }, [trigger])
  if (visible) return null
  const { completed, total } = plan.report
  return <div className="check-shortcut">
    <span role="status">{t.summary(completed, total)} · {planNotice(plan)}</span>
    <Button size="1" variant="ghost" type="button" onClick={() => {
      if (trigger.getAttribute('aria-expanded') === 'false') trigger.click()
      trigger.focus({ preventScroll: true })
      trigger.scrollIntoView({ block: 'start' })
    }}><ArrowUpToLine size={14} aria-hidden />{t.locate}</Button>
  </div>
}

function CheckPlanCard({ client, queryKey, plan, unavailable, disconnected, triggerRef }: {
  client: Client; queryKey: PlanKey; plan: CheckPlan; unavailable?: string; disconnected: boolean
  triggerRef?: Ref<HTMLButtonElement>
}) {
  const cache = useQueryClient()
  const sending = useRef(false)
  const control = useMutation({
    mutationKey: [...queryKey, plan.id], mutationFn: client.control, retry: false, networkMode: 'always',
    onSuccess: async result => {
      await cache.cancelQueries({ queryKey, exact: true })
      cache.setQueryData<CheckPlan[]>(queryKey, old => old && currentPlans(old, result, 'control'))
    },
    onSettled: () => {
      sending.current = false
      void cache.invalidateQueries({ queryKey, exact: true })
    },
  })
  const disabled = !!unavailable || control.isPending
  const act: Action = (action, step) => {
    if (disabled || sending.current) return
    sending.current = true
    control.mutate({ action, planId: plan.id, version: plan.version, step, operationId: crypto.randomUUID() })
  }
  const { active, counts, pause, resume, stop } = checkSummary(plan)
  const { report, intent } = plan
  const running = !disconnected && active?.state === 'running'
  const [clock, setClock] = useState(Date.now)
  useEffect(() => {
    if (!running) return
    setClock(Date.now())
    const timer = window.setInterval(() => setClock(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [running])
  const now = disconnected ? undefined : clock
  const attempt = active && ['running', 'starting', 'unconfirmed'].includes(active.state) ? active.attempts.at(-1) : undefined
  const label = <><ListChecks size={16} aria-hidden /><span>
    {t.progress(report.completed, report.total)}
    {intent !== 'active' && <> · {t.intent[intent]}</>}
    {active ? <> · {active.key} {t.kind[active.kind]} · {t.state[active.state]}</>
      : !disconnected && intent === 'active' && <> · {report.passed ? t.passed : planNotice(plan)}</>}
    {report.passed && report.tests !== undefined && <> · {t.tests(report.tests)}</>}
    {attempt && <> · {attemptTime(attempt, now)}</>}
    {disconnected && <> · {t.saved}</>}
  </span></>
  const needsAttention = !report.passed && (intent !== 'active' || !!plan.reason || !active ||
    active.state === 'approval' || active.state === 'unconfirmed' || plan.steps.some(step =>
      step.retryable || step.attempts.length > 1 || ['failed', 'timeout', 'interrupted'].includes(step.state)))
  const controls = <div className="check-row check-controls">
    {(pause || resume) && <Button type="button" size="1" variant="soft" color={resume ? undefined : 'gray'}
      disabled={disabled} onClick={() => act(resume ? 'resume' : 'pause')}>{resume ? t.resume : t.pause}</Button>}
    {stop && <Button type="button" size="1" color="red" variant="soft" disabled={disabled} onClick={() => act('stop')}>{t.stop}</Button>}
    {plan.reason && (active || intent !== 'active' || disconnected) && <span>{t.reason[plan.reason]}</span>}
    {!report.passed && (unavailable || control.isPending) && <span role="status">{unavailable ?? t.busy}</span>}
    {control.isError && <span role="alert">{t.controlError}</span>}
  </div>
  return <ActivityDisclosure className="check-plan" label={label} autoOpen={needsAttention} triggerRef={triggerRef}
    progress={() => controls}>
    <ol>{plan.steps.map(step => <Step key={step.key} plan={plan} step={step} now={now} disabled={disabled} act={act} />)}</ol>
    <div className="check-row"><strong>{disconnected ? t.saved : t.report}</strong>{counts}<span>{t.tests(report.tests)}</span></div>
    <small>{t.scope} {t.plan} <code>{plan.id}</code></small>
  </ActivityDisclosure>
}

export function useCheckPlans({ client, projectId, runtimeId, sessionId, enabled, busy, lastMessage, isolated, syncing }: {
  client: Client; projectId?: string; runtimeId?: string; sessionId: string; enabled: boolean; busy: boolean
  lastMessage?: string; isolated: boolean; syncing: boolean
}) {
  const cache = useQueryClient()
  const queryKey = useMemo(() => checkPlanKey(sessionId, projectId, runtimeId), [sessionId, projectId, runtimeId])
  const { data, error, isError, isPaused, refetch } = useQuery({
    queryKey, enabled, gcTime: 0, retry: false, refetchOnWindowFocus: 'always', refetchOnReconnect: 'always',
    queryFn: async ({ signal }) => {
      const result = await client.plans(signal)
      return currentPlans(cache.getQueryData<CheckPlan[]>(queryKey), result, 'poll')
    },
    refetchInterval: query => {
      if (busy || query.state.data?.some(plan => plan.steps.some(step => ['starting', 'running', 'waiting', 'approval'].includes(step.state)))) return 1000
      return query.state.data?.length || query.state.error ? 4000 : 10000
    },
  })
  useEffect(() => {
    if (enabled) void refetch()
  }, [enabled, busy, lastMessage, isolated, refetch])
  const denied = error && 'status' in error && [401, 403, 404].includes(Number(error.status))
  const { groups, attempts } = useMemo(() => checkTimeline(enabled && data && !denied ? data : []), [enabled, data, denied])
  const disconnected = isError || isPaused
  const unavailable = disconnected ? t.readError : isolated ? t.isolated : syncing ? t.syncing : undefined
  const foreground = enabled && !unavailable && data ? foregroundPlan(data) : undefined
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null)
  const cards = useMemo(() => new Map(Array.from(groups, ([id, plans]) => [id, plans.map(plan =>
    <CheckPlanCard key={JSON.stringify([...queryKey, plan.id])} client={client} plan={plan} queryKey={queryKey}
      triggerRef={plan === foreground ? setTrigger : undefined} unavailable={unavailable} disconnected={disconnected} />
  )] as const)), [groups, queryKey, unavailable, disconnected, client, foreground])
  return {
    shortcut: foreground && trigger && <PlanShortcut plan={foreground} trigger={trigger} />,
    attempts, cards,
    error: enabled && disconnected && <div className="check-row" role="alert">{t.readError}
      <Button type="button" size="1" variant="soft" onClick={() => void refetch()}>{t.refresh}</Button>
    </div>,
  }
}
