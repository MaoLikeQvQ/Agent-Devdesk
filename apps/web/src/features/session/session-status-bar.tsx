import { contextCopy } from './context-zh-CN'
import { Popover, Button } from '@radix-ui/themes'
import { Sparkles } from 'lucide-react'
import { memo, useEffect, useState } from 'react'
import type { SessionStats } from '../../shared/api/types'
import { copy, locale } from '../../shared/i18n/zh-CN'
import { formatModelDisplayName } from '../../shared/model-catalog'

const integer = new Intl.NumberFormat(locale)
const rate = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 })

/** 将 Token 数格式化为紧凑易读文本（如 728K、8.53M） */
function formatTok(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value < 1_000) return String(Math.round(value))
  const units = ['K', 'M', 'B']
  let unitIdx = -1
  let scaled = value
  while (scaled >= 1_000 && unitIdx < units.length - 1) {
    scaled /= 1_000
    unitIdx += 1
  }
  const decimals = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2
  const text = scaled.toFixed(decimals).replace(/\.0+$/, '').replace(/(\.\d)0$/, '$1')
  if (Number(text) >= 1_000 && unitIdx < units.length - 1) {
    return `1${units[unitIdx + 1]}`
  }
  return `${text}${units[unitIdx]}`
}

/** 胶囊用简短耗时（如 10s、1m2s） */
function formatShortDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  const totalSec = Math.max(1, Math.round(ms / 1000))
  if (totalSec < 60) return `${totalSec}s`
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return sec ? `${min}m${sec}s` : `${min}m`
}

/** 浮卡用完整中文耗时（如 1分2秒、19分23秒） */
function formatLongDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 秒'
  if (ms < 1_000) return '<1 秒'
  const totalSec = Math.round(ms / 1000)
  const hour = Math.floor(totalSec / 3600)
  const min = Math.floor((totalSec % 3600) / 60)
  const sec = totalSec % 60
  if (hour > 0) return `${hour}小时${min}分${sec}秒`
  if (min > 0) return sec > 0 ? `${min}分${sec}秒` : `${min}分`
  return `${sec} 秒`
}

function formatApproxUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '~$0'
  if (usd < 0.01) return '< $0.01'
  return `~$${Number(usd.toFixed(2))}`
}

function formatWindowShort(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '—'
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`
  }
  return `${Math.round(tokens / 1_000)}K`
}

function contextTone(pct: number): 'risk' | 'attention' | 'normal' {
  if (pct >= 90) return 'risk'
  if (pct >= 75) return 'attention'
  return 'normal'
}

export const SessionStatusBar = memo(function SessionStatusBar({
  stats,
  modelLabelOverride,
  contextWindowOverride,
  onContext,
}: {
  stats?: SessionStats
  modelLabelOverride?: string
  contextWindowOverride?: number | null
  onContext?: () => void
}) {
  const isLive = !!stats?.activeTurnStartedAt
  const [now, setNow] = useState(Date.now)

  useEffect(() => {
    if (!stats?.activeTurnStartedAt) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [stats?.activeTurnStartedAt])

  if (!stats || (stats.turns === 0 && stats.steps === 0 && !stats.activeTurnStartedAt)) {
    return null
  }

  const activeElapsedMs = stats.activeTurnStartedAt
    ? Math.max(0, now - Date.parse(stats.activeTurnStartedAt))
    : undefined
  const currentTurnMs = activeElapsedMs ?? stats.lastTurnDurationMs
  const totalElapsedMs = stats.totalDurationMs + (activeElapsedMs ?? 0)
  const avgStepMs = stats.steps > 0 && totalElapsedMs > 0 ? totalElapsedMs / stats.steps : undefined

  const cacheHitPct = stats.tokens.cacheHitRate !== null
    ? Math.round(stats.tokens.cacheHitRate * 100)
    : undefined
  const cacheHitExact = stats.tokens.cacheHitRate !== null
    ? `${(stats.tokens.cacheHitRate * 100).toFixed(1)}%`
    : undefined

  const reasoning = stats.tokens.reasoning
  const replyOnly = reasoning !== undefined ? Math.max(0, stats.tokens.output - reasoning) : undefined

  const ctxWindow = contextWindowOverride && contextWindowOverride > 0
    ? contextWindowOverride
    : stats.context.contextWindow
  const ctxPctRaw = ctxWindow > 0 ? (stats.context.currentTokens / ctxWindow) * 100 : 0
  const ctxPctRounded = Math.min(100, Math.round(ctxPctRaw))
  const ctxPctText = ctxPctRaw > 0 && ctxPctRaw < 1 ? ctxPctRaw.toFixed(1) : ctxPctRaw.toFixed(1).replace(/\.0$/, '')
  const ctxTone = contextTone(ctxPctRaw)
  const modelDisplay = modelLabelOverride
    || (stats.context.modelId ? formatModelDisplayName(stats.context.modelId) : copy.sessionModel)

  const lastStep = stats.context.lastStep
  const speed = lastStep?.outputTokensPerSecond
  const tps = speed !== undefined && Number.isFinite(speed) && speed > 0 ? copy.tokensPerSecond(rate.format(speed)) : undefined
  const cachedCtxWidth = ctxWindow > 0 && lastStep
    ? Math.min(100, (lastStep.cacheRead / ctxWindow) * 100)
    : 0
  const newInputWidth = ctxWindow > 0 && lastStep
    ? Math.min(Math.max(0, 100 - cachedCtxWidth), (lastStep.newInput / ctxWindow) * 100)
    : Math.min(100, ctxPctRaw)

  return <div className="session-status-wrap">
    <div className="session-status-bar" role="region" aria-label={copy.sessionStatusBar}>
      {/* 第 1 段：对话统计（轮次 / 用时 / 步数） */}
      <Popover.Root>
        <Popover.Trigger>
          <button type="button" className="status-pill-segment">
            <span className="status-pill-dot" data-live={isLive || undefined} aria-hidden="true" />
            <span className="count">{copy.turnsLabel(stats.turns)}</span>
            {currentTurnMs !== undefined && (
              <span className="status-pill-secondary count">· {copy.currentTurnElapsed(formatShortDuration(currentTurnMs))}</span>
            )}
          </button>
        </Popover.Trigger>
        <Popover.Content side="top" align="start" sideOffset={10} className="status-popover">
          <header className="status-popover-head">
            <span className="status-popover-title">
              <span className="status-pill-dot" data-live={isLive || undefined} aria-hidden="true" />
              <strong>{copy.sessionStats}</strong>
            </span>
            <span className="status-popover-badge count">{copy.turnsAndSteps(stats.turns, stats.steps)}</span>
          </header>
          <dl className="status-popover-rows">
            <div>
              <dt>{copy.totalDuration}</dt>
              <dd className="count">{formatLongDuration(totalElapsedMs)}</dd>
            </div>
            <div>
              <dt>{copy.modelSteps}</dt>
              <dd className="count">{copy.stepsUnit(stats.steps)}</dd>
            </div>
            <div>
              <dt>{copy.toolCallCount}</dt>
              <dd className="count">{copy.timesUnit(stats.toolCalls)}</dd>
            </div>
            {avgStepMs !== undefined && <div>
              <dt>{copy.avgStepDuration}</dt>
              <dd className="count">{formatLongDuration(avgStepMs)}</dd>
            </div>}
            {currentTurnMs !== undefined && <>
              <div className="status-popover-divider" aria-hidden="true" />
              <div>
                <dt>{copy.thisTurnDuration}</dt>
                <dd className="count">{formatLongDuration(currentTurnMs)}</dd>
              </div>
            </>}
          </dl>
        </Popover.Content>
      </Popover.Root>

      <span className="status-pill-sep" aria-hidden="true" />

      {/* 第 2 段：Token 用量与缓存命中 */}
      <Popover.Root>
        <Popover.Trigger>
          <button type="button" className="status-pill-segment">
            <Sparkles size={12} className="status-pill-sparkle" aria-hidden="true" />
            <span className="count">{formatTok(stats.tokens.total)} tok</span>
            {tps && <span className="count" title={copy.lastStepTps}>· {tps}</span>}
            {cacheHitPct !== undefined && (
              <span className="status-pill-secondary count">· {copy.cacheHitShort(cacheHitPct)}</span>
            )}
          </button>
        </Popover.Trigger>
        <Popover.Content side="top" align="center" sideOffset={10} className="status-popover">
          <header className="status-popover-head">
            <span className="status-popover-title">
              <Sparkles size={13} className="status-pill-sparkle" aria-hidden="true" />
              <strong>{copy.tokenUsage}</strong>
            </span>
            <span className="status-popover-badge count" title={`${integer.format(stats.tokens.total)} tok`}>
              {formatTok(stats.tokens.total)} tok
            </span>
          </header>
          <dl className="status-popover-rows">
            <div>
              <dt>{copy.lastStepTps}</dt>
              <dd className="count">{tps ?? '—'}</dd>
            </div>
            {cacheHitExact && <div>
              <dt>{copy.cacheHitRate}</dt>
              <dd className="count">{cacheHitExact}</dd>
            </div>}
            <div>
              <dt>{copy.uncachedInput}</dt>
              <dd className="count">{formatTok(stats.tokens.uncachedInput)} tok</dd>
            </div>
            <div>
              <dt>{copy.cacheRead}</dt>
              <dd className="count">{formatTok(stats.tokens.cacheRead)} tok</dd>
            </div>
            {stats.tokens.cacheWrite > 0 && <div>
              <dt>{copy.cacheWrite}</dt>
              <dd className="count">{formatTok(stats.tokens.cacheWrite)} tok</dd>
            </div>}
            <div>
              <dt>{copy.outputTokens}</dt>
              <dd className="count">{formatTok(stats.tokens.output)} tok</dd>
            </div>
            {reasoning !== undefined && reasoning > 0 && replyOnly !== undefined && <div>
              <dt>{copy.reasoningSplit}</dt>
              <dd className="count">{formatTok(reasoning)} / {formatTok(replyOnly)} tok</dd>
            </div>}
            {(stats.tokens.estimatedUsd !== null || stats.tokens.cacheSavedUsd !== null) && <>
              <div className="status-popover-divider" aria-hidden="true" />
              {stats.tokens.estimatedUsd !== null && <div>
                <dt>{copy.estimatedCostLabel}</dt>
                <dd className="count">{formatApproxUsd(stats.tokens.estimatedUsd)}</dd>
              </div>}
              {stats.tokens.cacheSavedUsd !== null && stats.tokens.cacheSavedUsd > 0 && <div>
                <dt>{copy.cacheSavedCost}</dt>
                <dd className="count status-val-good">{formatApproxUsd(stats.tokens.cacheSavedUsd)}</dd>
              </div>}
            </>}
          </dl>
        </Popover.Content>
      </Popover.Root>

      <span className="status-pill-sep" aria-hidden="true" />

      {/* 第 3 段：当前上下文窗口占用 */}
      <Popover.Root>
        <Popover.Trigger>
          <button type="button" className="status-pill-segment status-pill-context">
            <span className="status-pill-model" title={modelDisplay}>{modelDisplay}</span>
            <span className={'ctx-mini-bar tone-' + ctxTone} aria-hidden="true">
              <span className="ctx-mini-fill" style={{ width: `${ctxPctRounded}%` }} />
            </span>
            <span className="count">{ctxPctRounded}%</span>
          </button>
        </Popover.Trigger>
        <Popover.Content side="top" align="end" sideOffset={10} className="status-popover status-popover-context">
          <header className="status-popover-head">
            <span className="status-popover-title status-context-heading">
              <strong>{copy.currentContext} · {modelDisplay}</strong>
              <span className="status-context-pct count">{ctxPctText}%</span>
            </span>
            <span className="status-popover-badge count">
              {stats.context.estimated && '≈ '}{formatTok(stats.context.currentTokens)} / {formatWindowShort(ctxWindow)}
            </span>
          </header>

          <div className={'ctx-bar-track tone-' + ctxTone} aria-hidden="true">
            {lastStep ? <>
              <span className="ctx-bar-seg-cache" style={{ width: `${cachedCtxWidth}%` }} />
              <span className="ctx-bar-seg-new" style={{ width: `${newInputWidth}%` }} />
            </> : (
              <span className="ctx-bar-seg-cache" style={{ width: `${Math.min(100, ctxPctRaw)}%` }} />
            )}
          </div>

          <dl className="status-popover-rows">
            {lastStep && <>
              <div>
                <dt><span className="ctx-legend-dot is-cache" aria-hidden="true" />{copy.cachedContextReuse}</dt>
                <dd className="count">{formatTok(lastStep.cacheRead)} tok</dd>
              </div>
              <div>
                <dt><span className="ctx-legend-dot is-new" aria-hidden="true" />{copy.stepNewInput}</dt>
                <dd className="count">{formatTok(lastStep.newInput)} tok</dd>
              </div>
              <div>
                <dt>{copy.stepOutput}</dt>
                <dd className="count">{formatTok(lastStep.output)} tok</dd>
              </div>
              {lastStep.cacheReuseRate !== null && <div>
                <dt>{copy.stepCacheReuse}</dt>
                <dd className="count">{(lastStep.cacheReuseRate * 100).toFixed(1)}%</dd>
              </div>}
            </>}
            <div className="status-popover-divider" aria-hidden="true" />
            <div>
              <dt>{copy.currentModelPeak}</dt>
              <dd className="count">{formatTok(stats.context.peakTokens)} tok</dd>
            </div>
          </dl>

          {onContext && <Popover.Close><Button size="1" variant="soft" onClick={onContext}>{contextCopy.manage}</Button></Popover.Close>}
          {!!stats.context.previousModels?.length && <div className="status-prev-models">
            <span className="status-prev-title">{copy.previousModelsContext}</span>
            {stats.context.previousModels.map(prev => {
              const prevWindow = prev.contextWindow ?? ctxWindow
              const prevPct = prevWindow > 0 ? Math.min(100, (prev.peakContextTokens / prevWindow) * 100) : 0
              return <div key={prev.modelId} className="status-prev-item">
                <div className="status-prev-row">
                  <span className="status-prev-name">
                    <span className="ctx-legend-dot is-prev" aria-hidden="true" />
                    {formatModelDisplayName(prev.modelId)}
                  </span>
                  <span className="count">
                    {prevPct.toFixed(1)}% · {formatTok(prev.peakContextTokens)} / {formatWindowShort(prevWindow)}
                  </span>
                </div>
                <div className="ctx-bar-track is-compact" aria-hidden="true">
                  <span className="ctx-bar-seg-cache" style={{ width: `${prevPct}%` }} />
                </div>
              </div>
            })}
          </div>}
        </Popover.Content>
      </Popover.Root>
    </div>
  </div>
})
