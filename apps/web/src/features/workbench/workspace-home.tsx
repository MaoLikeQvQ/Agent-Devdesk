import { Coins, Cpu } from 'lucide-react'
import type { Ref } from 'react'
import type { BoardTask, Project, UsageSummary } from '../../shared/api/types'
import { copy, locale } from '../../shared/i18n/zh-CN'
import { TaskBoard } from '../task-board/task-board'

const number = new Intl.NumberFormat(locale)
const exactDollars = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 6,
})
const compactDollars = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2,
})

function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '0'
  if (value < 1_000) return String(Math.round(value))
  const units = ['K', 'M', 'B', 'T']
  let unitIndex = -1
  let scaled = value
  while (scaled >= 1_000 && unitIndex < units.length - 1) {
    scaled /= 1_000
    unitIndex += 1
  }
  let rounded = Math.round(scaled * 10) / 10
  if (rounded >= 1_000 && unitIndex < units.length - 1) {
    rounded = Math.round((rounded / 1_000) * 10) / 10
    unitIndex += 1
  }
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace(/\.0$/, '')
  return text + units[unitIndex]
}

function formatCompactUsd(usd: number | null | undefined, tokens: number | undefined): string {
  if (tokens === undefined) return '—'
  if (usd == null) return tokens === 0 ? '$0.00' : '—'
  if (usd <= 0) return '$0.00'
  if (usd < 0.0001) return '<$0.0001'
  if (usd < 0.01) return '$' + Number(usd.toFixed(4))
  return compactDollars.format(usd)
}

function UsageOverview({ usage }: { usage?: UsageSummary }) {
  const totalTokenTitle = usage ? number.format(usage.totalTokens) + ' Token' : undefined
  const todayTokenTitle = usage ? number.format(usage.todayTokens) + ' Token' : undefined
  const totalCostTitle = usage?.estimatedUsd != null ? exactDollars.format(usage.estimatedUsd) : undefined
  const todayCostTitle = usage?.todayEstimatedUsd != null ? exactDollars.format(usage.todayEstimatedUsd) : undefined

  return <section className="usage-overview" aria-label={copy.usageOverview}>
    <article className="usage-metric-card">
      <header className="usage-metric-head">
        <span className="usage-metric-title"><Cpu size={13} aria-hidden="true" />{copy.tokenUsage}</span>
        <span className="usage-metric-tag">{copy.cumulative}</span>
      </header>
      <strong className="usage-metric-value count" title={totalTokenTitle}>
        {usage ? formatCompactTokens(usage.totalTokens) : '—'}
      </strong>
      <div className="usage-metric-foot">
        <span>{copy.today}</span>
        <span className="usage-metric-today count" title={todayTokenTitle}>
          {usage ? formatCompactTokens(usage.todayTokens) : '—'}
        </span>
      </div>
    </article>

    <article className="usage-metric-card">
      <header className="usage-metric-head">
        <span className="usage-metric-title"><Coins size={13} aria-hidden="true" />{copy.estimatedCostLabel}</span>
        <span className="usage-metric-tag">{copy.cumulative}</span>
      </header>
      <strong className="usage-metric-value count" title={totalCostTitle}>
        {formatCompactUsd(usage?.estimatedUsd, usage?.totalTokens)}
      </strong>
      <div className="usage-metric-foot">
        <span>{copy.today}</span>
        <span className="usage-metric-today count" title={todayCostTitle}>
          {formatCompactUsd(usage?.todayEstimatedUsd, usage?.todayTokens)}
        </span>
      </div>
    </article>
  </section>
}

export function WorkspaceHome({ tasks, projects, usage, showProject, awaitingAnswerTaskIds, openTask, boardHeading }: {
  tasks: BoardTask[]
  projects: Project[]
  usage?: UsageSummary
  showProject: boolean
  awaitingAnswerTaskIds: string[]
  openTask: (id: string) => void
  boardHeading: Ref<HTMLHeadingElement>
}) {
  return <div className="workspace-home">
    <UsageOverview usage={usage} />
    <TaskBoard
      tasks={tasks}
      projects={projects}
      showProject={showProject}
      awaitingAnswerTaskIds={awaitingAnswerTaskIds}
      openTask={openTask}
      headingRef={boardHeading}
    />
  </div>
}
