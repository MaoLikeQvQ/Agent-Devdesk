import { copy } from '../../shared/i18n/zh-CN'
import { MarkdownBody } from '../../shared/ui/ui'
import { scopeCopy } from './scope-summary-zh-CN'
import './scope-summary.css'

const visibleCount = 3

export function ScopeSummary({ goal, criteria, verification, showBoundary = true }: {
  goal: string
  criteria: readonly string[]
  verification?: string
  showBoundary?: boolean
}) {
  return <div className="scope-summary">
    <strong>{scopeCopy.goal}</strong>
    <MarkdownBody>{goal}</MarkdownBody>
    <strong>{copy.criteriaCount(criteria.length)}</strong>
    <ul>{criteria.slice(0, visibleCount).map((item, i) => <li key={i}>{item}</li>)}</ul>
    {criteria.length > visibleCount && <details>
      <summary>{scopeCopy.more(criteria.length - visibleCount)}</summary>
      <ul>{criteria.slice(visibleCount).map((item, i) => <li key={i}>{item}</li>)}</ul>
    </details>}
    {verification && <small>{scopeCopy.verification}：{verification}</small>}
    {showBoundary && <small>{scopeCopy.boundary}</small>}
  </div>
}
