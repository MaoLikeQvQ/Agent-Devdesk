import { Button } from '@radix-ui/themes'
import { ChevronRight, CircleAlert, Globe, Terminal } from 'lucide-react'
import type { Detail } from '../../shared/api/types'
import { copy, date } from '../../shared/i18n/zh-CN'
import { boardStatus, taskIssue } from '../task-board/task-sections'
import { ExecutionTiming } from './execution-timing-view'
import { checkOutput, diagnosticText, latestFailures, latestLead } from './execution-model'

export function ExecutionSummary({
  detail, openChecks, historical,
}: { detail: Detail; openChecks: () => void; historical: boolean }) {
  const { task, question } = detail
  const status = boardStatus(task, !!question)
  const blocked = status === 'verificationBlocked'
  const issue = taskIssue(task, !!question)
  const failures = latestFailures(detail)
  const next = historical ? undefined :
    status === 'awaitingAnswer' ? copy.waitingReply : status === 'retrying' ? copy.retryingHint :
    blocked ? (task.progress?.remaining ? copy.checkEvidence : copy.checkAgain) :
    task.resumeAt === 'implement' && (task.status === 'failed' || task.status === 'interrupted') ? copy.resumeShared : undefined
  const latest = latestLead(detail)
  if (!latest && !issue && !next) return null
  const showChecks = !question && (blocked || task.status === 'failed' || task.status === 'interrupted')
  const report = <section className="task-report" aria-label={historical ? copy.previousAttempt : copy.runOverview}>
    <header>
      {!historical && <h2>{copy.runOverview}</h2>}
      {latest && <time dateTime={latest.startedAt}>{date(latest.startedAt)}{latest.endedAt && ' – ' + date(latest.endedAt)}</time>}
      {showChecks && <Button variant="ghost" size="1" type="button" onClick={openChecks}>{copy.viewCheckDetails}<ChevronRight size={14} /></Button>}
    </header>
    {latest && <ExecutionTiming key={latest.id} lead={latest} detail={detail} />}
    {(issue || next) && <div className="task-report-notice" role="status">
      {issue && <strong><CircleAlert size={16} />{issue}</strong>}
      {next && <p>{next}</p>}
    </div>}
    {failures.length > 0 && <div aria-label={copy.recentFailures} role="group">
      {failures.map(({ name, event, attempts, seconds }) => <details key={name} className="task-failed-check">
        <summary>
          {name === 'run_check' ? <Terminal size={16} /> : <Globe size={16} />}
          <span>{name === 'run_check' ? copy.sourceCheck : copy.browserCheck}</span>
          <span className="task-failure-note">{checkOutput(event).includes('预览进程提前退出') ? copy.previewExited :
            seconds !== undefined && copy.lastDuration(seconds)}</span>
          <span className="task-failure-count">{copy.failedAttempts(attempts)}</span><ChevronRight size={14} />
        </summary>
        <pre>{checkOutput(event)}</pre>
      </details>)}
    </div>}
    {task.error && issue && task.error !== issue && <details className="task-original">
      <summary>{copy.failureDetails}</summary><pre>{diagnosticText(task.error)}</pre>
    </details>}
  </section>
  if (!historical) return report
  return <details key={latest?.id ?? task.updatedAt}>
    <summary><ChevronRight size={14} />{copy.previousAttempt}<span>{date(latest?.endedAt ?? task.updatedAt)}</span></summary>
    {report}
  </details>
}
