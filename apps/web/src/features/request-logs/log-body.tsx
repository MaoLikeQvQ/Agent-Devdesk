import type { RequestLogEntry } from '@agent-devdesk/contracts'
import { Button, IconButton, SegmentedControl, Select, Tooltip } from '@radix-ui/themes'
import { Braces, Check, ChevronRight, CodeXml, Copy, FoldVertical, UnfoldVertical } from 'lucide-react'
import { memo, useEffect, useMemo, useState } from 'react'
import { copy } from '../../shared/i18n/zh-CN'

const text = copy.requestLog

function JsonValue({ value, name, index, comma, expanded }: {
  value: unknown; name?: string; index?: number; comma?: boolean; expanded: boolean
}) {
  const key = name !== undefined && <><span className="json-key">{JSON.stringify(name)}</span>{': '}</>
  const end = comma ? ',' : ''
  if (value === null || typeof value !== 'object') return <div className="json-line">
    {key}<span data-type={value === null ? 'null' : typeof value}>{JSON.stringify(value)}</span>{end}
  </div>
  const array = Array.isArray(value)
  const entries = Object.entries(value)
  const [left, right] = array ? ['[', ']'] : ['{', '}']
  if (!entries.length) return <div className="json-line">{key}{left}{right}{end}</div>
  return <details className="json-branch" open={expanded}>
    <summary className="json-line">
      <ChevronRight size={13} aria-hidden />
      {index !== undefined && <span className="sr-only">{text.arrayItem(index)}</span>}
      {key}{left}<span className="json-count">{text.itemCount(entries.length)}{right}{end}</span>
    </summary>
    <div className="json-children">
      {entries.map(([field, child], i) => <JsonValue key={field} name={array ? undefined : field}
        index={array ? i : undefined} value={child} comma={i < entries.length - 1} expanded={expanded} />)}
    </div>
    <div className="json-line">{right}{end}</div>
  </details>
}

const JsonTree = memo(function JsonTree({ value, expanded }: { value: object; expanded: boolean }) {
  return <JsonValue value={value} expanded={expanded} />
})

type Props = {
  body: string
  label: string
  comparison?: RequestLogEntry['comparison']
  spacing: string
  setSpacing: (spacing: string) => void
}

export function LogBody({ body, label, comparison, spacing, setSpacing }: Props) {
  const [scope, setScope] = useState('changes')
  const [raw, setRaw] = useState(false)
  const [expanded, setExpanded] = useState(true)
  const [feedback, setFeedback] = useState('')
  const changes = scope === 'changes' && comparison
  const content = changes ? changes.request : body
  const identical = changes && content === '{}'
  const parsed = useMemo(() => {
    try {
      const value = JSON.parse(content)
      return value && typeof value === 'object' ? value : null
    } catch { return null }
  }, [content])
  useEffect(() => {
    if (!feedback) return
    const timer = window.setTimeout(() => setFeedback(''), 1800)
    return () => window.clearTimeout(timer)
  }, [feedback])
  const foldLabel = expanded ? text.collapse : text.expand
  const modeLabel = raw ? text.parsed : text.raw
  const copyLabel = feedback || text.copyBody
  return <>
    <div className="log-body-controls">
      {comparison && <SegmentedControl.Root size="1" aria-label={text.range} value={scope}
        onValueChange={value => { setScope(value); setFeedback('') }}>
        <SegmentedControl.Item value="changes">{text.changes}</SegmentedControl.Item>
        <SegmentedControl.Item value="full">{text.full}</SegmentedControl.Item>
      </SegmentedControl.Root>}
      {!identical && <div className="log-body-tools">
        <Select.Root size="1" value={spacing} onValueChange={setSpacing}>
          <Select.Trigger variant="ghost" aria-label={text.spacing} />
          <Select.Content>
            {Object.entries(text.density).map(([key, title]) => <Select.Item key={key} value={key}>{title}</Select.Item>)}
          </Select.Content>
        </Select.Root>
        {parsed && !raw && <Tooltip content={foldLabel}><IconButton size="1" variant="ghost" color="gray"
          aria-label={foldLabel} onClick={() => setExpanded(!expanded)}>
          {expanded ? <FoldVertical size={15} /> : <UnfoldVertical size={15} />}
        </IconButton></Tooltip>}
        {parsed && <Tooltip content={modeLabel}><Button size="1" variant="ghost" color="gray" onClick={() => setRaw(!raw)}>
          {raw ? <Braces size={14} /> : <CodeXml size={14} />}{modeLabel}
        </Button></Tooltip>}
        <Tooltip content={copyLabel}><IconButton size="1" variant="ghost" color="gray" aria-label={copyLabel}
          onClick={async () => {
            try { await navigator.clipboard.writeText(content); setFeedback(copy.copied) }
            catch { setFeedback(copy.copyFailed) }
          }}>
          {feedback === copy.copied ? <Check size={14} /> : <Copy size={14} />}
        </IconButton></Tooltip>
        {feedback && <span className="sr-only" role="status">{feedback}</span>}
      </div>}
    </div>
    {changes && <small className="log-comparison">{text.compared(changes.previousAt, changes.skipped)}</small>}
    {identical ? <small>{text.identical}</small> :
      <div key={scope + raw} className="log-body" data-spacing={spacing} tabIndex={0} role="region" aria-label={label}>
        {parsed && !raw ? <JsonTree key={String(expanded)} value={parsed} expanded={expanded} /> : <pre>{content}</pre>}
      </div>}
  </>
}
