import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Progress } from '@radix-ui/themes'
import type { MainDetail } from '@agent-devdesk/contracts'
import type { CompactionReceipt, SessionContext } from '@agent-devdesk/contracts/engine/session-context.js'
import { ErrorBox, Loading, Modal } from '../../shared/ui/ui'
import { copy, locale } from '../../shared/i18n/zh-CN'
import type { ContextCommand } from '../runtime/chat/references'
import { contextCopy as t } from './context-zh-CN'
import './context-panel.css'

const format = (value: number) => value.toLocaleString(locale)
type Open = (name?: ContextCommand) => void
export const useContextCommand = () => useState<ContextCommand>()

export function sessionMetrics({ stats, session, messages }: MainDetail): SessionContext {
  const tokens = stats?.tokens
  return {
    ...stats?.context,
    blocked: session.archived ? 'archived' : !messages.length || stats?.context.compactable === false ? 'short' : undefined,
    tokens: tokens && { ...tokens, input: tokens.uncachedInput },
    estimatedUsd: tokens?.estimatedUsd,
  }
}

function percent(data?: SessionContext) {
  return data?.contextWindow && data.currentTokens != null ? Math.round(data.currentTokens / data.contextWindow * 100) : 0
}

export function ContextTrigger({ data, open }: { data?: SessionContext; open: Open }) {
  const reached = !!data?.threshold && (data.currentTokens ?? 0) >= data.threshold
  return <div className="session-status-wrap">
    <button type="button" className="status-pill-segment" onClick={() => open('context')}>
      {t.title.context}
      {!!data?.contextWindow && <>
        <span className={'ctx-mini-bar tone-' + (reached ? 'attention' : 'normal')} aria-hidden>
          <span className="ctx-mini-fill" style={{ width: Math.min(100, percent(data)) + '%' }} />
        </span>
        {percent(data)}%
      </>}
      {reached && t.reached}
    </button>
    <button type="button" className="status-pill-segment" onClick={() => open('usage')}>{t.title.usage}</button>
  </div>
}

function Metric({ label, value }: { label: string; value: ReactNode }) {
  return <div className="context-metric"><span>{label}</span><strong>{value}</strong></div>
}

function Usage({ data }: { data: SessionContext }) {
  const { tokens, estimatedUsd, longContextRequests } = data
  if (!tokens?.total) return <p>{t.noUsage}</p>
  return <>
    {Object.entries(t.tokens).map(([key, label]) =>
      <Metric key={key} label={label} value={format(tokens[key as keyof typeof tokens])} />)}
    {longContextRequests != null && <Metric label={t.long} value={format(longContextRequests)} />}
    <Metric label={t.cost} value={estimatedUsd == null ? t.unknown : '$' + estimatedUsd.toLocaleString(locale, { maximumFractionDigits: 6 })} />
    <p>{t.usageNote}</p>
  </>
}

function Budget({ data }: { data: SessionContext }) {
  return <>
    {data.modelId && <Metric label={t.model} value={data.modelId} />}
    {!!data.contextWindow && <>
      <Metric label={data.estimated ? t.estimated : t.used} value={format(data.currentTokens ?? 0) + ' / ' + format(data.contextWindow)} />
      <Progress aria-label={t.window} value={Math.min(100, percent(data))} />
      {data.threshold !== undefined && <Metric label={t.threshold} value={data.threshold ? format(data.threshold) : t.off} />}
      {!!data.longContextLimit && <>
        <Metric label={t.pricing} value={format(data.longContextLimit)} />
        <p>{t.limits}</p>
      </>}
    </>}
    {data.breakdown && <>
      {Object.entries(data.breakdown).map(([key, value]) => value > 0 &&
        <Metric key={key} label={t.breakdown[key as keyof typeof t.breakdown]} value={'≈ ' + format(value)} />)}
      <p>{t.estimates}</p>
    </>}
  </>
}

type Props = {
  command: ContextCommand
  open: Open
  data?: SessionContext
  busy: boolean
  error?: unknown
  compact: (signal: AbortSignal) => Promise<CompactionReceipt>
  refresh: () => void
  children: ReactNode
}

export function ContextPanel({ command, open, data, busy, error, compact, refresh, children }: Props) {
  const controller = useRef<AbortController | null>(null)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<unknown>()
  const [receipt, setReceipt] = useState<CompactionReceipt>()
  useEffect(() => () => controller.current?.abort(), [])
  const blocked = busy ? 'busy' : data?.blocked
  async function start() {
    if (controller.current || blocked) return
    const request = new AbortController()
    controller.current = request
    setFailure(undefined)
    setPending(true)
    try {
      setReceipt(await compact(request.signal))
    } catch (cause) {
      setFailure(request.signal.aborted ? t.cancelled : cause)
    } finally {
      controller.current = null
      setPending(false)
      refresh()
    }
  }
  return <Modal title={t.title[command]} onClose={() => open()}>
    <div className="session-context">
      {command === 'memory' ? children : receipt ? <>
        <strong role="status">{t.success}</strong>
        <Metric label={t.before} value={format(receipt.before)} />
        <Metric label={t.after} value={format(receipt.estimatedAfter)} />
        <Metric label={t.duration} value={receipt.durationMs < 1000 ? t.milliseconds(receipt.durationMs) : t.seconds(format(receipt.durationMs / 1000))} />
      </> : pending ? <>
        <Loading label={t.running} />
        <Button variant="soft" onClick={() => controller.current?.abort()}>{t.stop}</Button>
      </> : error ? <ErrorBox error={error} retry={refresh} />
        : !data ? <Loading label={copy.loading} /> : command === 'usage' ? <Usage data={data} /> : <>
          <Budget data={data} />
          <ErrorBox error={failure} />
          {blocked ? <p>{t.blocked[blocked]}</p> : command === 'compact' ? <>
            <p>{t.confirm}</p>
            <Button onClick={() => void start()}>{t.start}</Button>
          </> : <Button variant="soft" onClick={() => open('compact')}>{t.title.compact}</Button>}
        </>}
    </div>
  </Modal>
}
