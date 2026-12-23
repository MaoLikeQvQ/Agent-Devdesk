import type { LocalAnswer, LocalCitation } from '@agent-devdesk/contracts/engine/knowledge.js'
import { Button, IconButton, TextArea } from '@radix-ui/themes'
import { ArrowLeft, ArrowUp, BookOpen, Settings2 } from 'lucide-react'
import * as React from 'react'
import { api } from '../../shared/api/client'
import { copy } from '../../shared/i18n/zh-CN'
import { t as labels } from '../runtime/knowledge/zh-CN'
import { localQuestions, type LocalState } from './local-question'

const t = copy.localKnowledge

function Evidence({ items }: { items: LocalCitation[] }) {
  return <details>
    <summary>{t.evidence(items.length)}</summary>
    {items.map(item => <figure key={item.key}>
      <figcaption>
        <strong>{item.owner} · {item.title}</strong>
        <div><code>{item.entryId}</code> · {t.version(item.version)} · {labels.citationSource(item.source)}</div>
      </figcaption>
      <blockquote>{item.quote}</blockquote>
    </figure>)}
  </details>
}

function Groups({ answer }: { answer: LocalAnswer }) {
  const citations = new Map(answer.citations.map(item => [item.key, item]))
  return answer.groups.map((group, index) => <section className="local-group" key={index}>
    <h3>{group.owner !== t.scope[group.scope] && <small>{t.scope[group.scope]}</small>}{group.owner}</h3>
    {(['facts', 'conflicts', 'suggestions'] as const).map(kind => group[kind].length > 0 &&
      <div key={kind} className={'local-' + kind}>
        <h4>{t[kind]}</h4>
        {group[kind].map((point, i) => <div className="local-point" key={i}>
          <p>{point.text}</p>
          {point.condition && <p className="local-condition">{t.condition}{point.condition}</p>}
          <Evidence items={point.citations.flatMap(key => citations.get(key) ?? [])} />
        </div>)}
      </div>)}
    {!group.suggestions.length && <p className="local-condition">{t.insufficient}</p>}
  </section>)
}

export function LocalResult({ state, retry }: { state: LocalState; retry: (q: string) => void }) {
  if (!('q' in state)) return <div className="local-intro">
    <BookOpen size={28} aria-hidden="true" />
    <h2>{t.prompt}</h2>
    <p>{t.hint}</p>
    {state.phase === 'cancelled' && <p role="status">{t.cancelled}</p>}
  </div>

  const answer = state.phase === 'answered' ? state.answer : undefined
  const partial = answer?.coverage === 'partial'
  const count = answer?.groups.length ?? 0
  return <div className="local-result">
    <h2>{state.q}</h2>
    {state.phase === 'waiting' && <p role="status">{t.waiting}</p>}
    {state.phase === 'failed' && <p role="alert">{t.failure[state.code]}</p>}
    {answer && <p role="status" className={partial ? 'local-partial' : undefined}>
      {partial ? count ? t.partial : t.partialEmpty : count ? t.ready(count) : t.empty}
    </p>}
    {(partial || state.phase === 'failed') && <Button type="button" variant="soft" onClick={() => retry(state.q)}>{copy.retry}</Button>}
    {answer && <Groups answer={answer} />}
  </div>
}

export function KnowledgeHome({ children }: { children: React.ReactNode }) {
  const [state, setState] = React.useState<LocalState>({ phase: 'home' })
  const [draft, setDraft] = React.useState('')
  const input = React.useRef<HTMLTextAreaElement>(null)
  const cancel = React.useRef<HTMLButtonElement>(null)
  const [questions] = React.useState(() => localQuestions(api.engine.askLocal, next => {
    if (next.phase === 'answered') setDraft(value => value.trim() === next.q ? '' : value)
    if (cancel.current === document.activeElement) input.current?.focus()
    setState(next)
  }))
  React.useLayoutEffect(() => questions.dispose, [questions])

  return <KnowledgePanel state={state} draft={draft} setDraft={setDraft} questions={questions} input={input} cancel={cancel}>
    {children}
  </KnowledgePanel>
}

type PanelProps = {
  state: LocalState
  draft: string
  setDraft: (value: string) => void
  questions: ReturnType<typeof localQuestions>
  input: React.RefObject<HTMLTextAreaElement | null>
  cancel: React.RefObject<HTMLButtonElement | null>
  children: React.ReactNode
}

export function KnowledgePanel({ state, draft, setDraft, questions, input, cancel, children }: PanelProps) {
  if (state.phase === 'manage') return <div className="local-management">
    <div className="local-toolbar">
      <Button autoFocus type="button" variant="soft" onClick={() => questions.leave('home')}>
        <ArrowLeft size={16} aria-hidden="true" />{t.back}
      </Button>
    </div>
    <div className="local-scroll">
      <React.Suspense fallback={<p role="status">{copy.loading}</p>}>{children}</React.Suspense>
    </div>
  </div>

  function send(q: string) {
    input.current?.focus()
    return questions.submit(q)
  }
  const waiting = state.phase === 'waiting'
  return <div className="local-knowledge">
    <div className="local-toolbar">
      <strong>{t.title}</strong>
      <Button type="button" variant="soft" color="gray" onClick={() => questions.leave('manage')}>
        <Settings2 size={16} aria-hidden="true" />{t.manage}
      </Button>
    </div>
    <div className="local-scroll" key={state.phase} tabIndex={0} role="region" aria-label={t.title}>
      <LocalResult state={state} retry={send} />
    </div>
    <div className="local-compose">
      <TextArea ref={input} autoFocus rows={2} maxLength={500} resize="none" aria-label={t.prompt}
        placeholder={t.placeholder} value={draft} autoComplete="off" autoCorrect="off" spellCheck={false}
        onChange={event => setDraft(event.target.value)} onKeyDown={questions.keyDown}
        onCompositionStart={() => questions.composition(true)} onCompositionEnd={() => questions.composition(false)} />
      {waiting && <Button ref={cancel} type="button" variant="soft" color="gray" onClick={() => {
        questions.leave('cancelled')
        input.current?.focus()
      }}>{copy.cancel}</Button>}
      <IconButton type="button" aria-label={t.send} title={t.send} radius="full"
        disabled={!draft.trim() || (waiting && draft.trim() === state.q)} onClick={() => send(draft)}>
        <ArrowUp aria-hidden="true" size={18} />
      </IconButton>
    </div>
  </div>
}
