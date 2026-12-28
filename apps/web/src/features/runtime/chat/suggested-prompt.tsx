import { Button } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type KeyboardEvent } from 'react'
import { copy } from '../../../shared/i18n/zh-CN'
import { ErrorBox } from '../../../shared/ui/ui'
import type { Draft } from '../../session/drafts'
import { PromptInput } from '../../session/prompt-input'
import { commands as knownCommands, editText, insertReference, referenceLabel, triggerAt, type Candidate, type Command } from './references'
import { chat } from './zh-CN'
import './chat.css'

type Props<T extends Command> = Omit<ComponentProps<typeof PromptInput>, 'value' | 'files' | 'onValueChange' | 'suggestions'> & {
  draft: Draft
  save: (draft: Draft) => void
  clear: (draft: Draft) => void
  scope: string
  candidates: (kind: 'file' | 'skill', query: string, signal: AbortSignal) => Promise<Candidate[]>
  commands: readonly T[]
  onCommand: (name: T) => void
}

type Suggestion = Command | Candidate
const optionName = (item: Suggestion) => typeof item === 'string' ? '/' + item : item.name
const optionDescription = (item: Suggestion) => typeof item === 'string' ? chat.command[item] : 'path' in item ? item.path : item.description

export function SuggestedPrompt<T extends Command>({ draft, save, clear, scope, candidates, commands, onCommand,
  onSubmit, maxLength = 32000, ...props }: Props<T>) {
  const [error, setError] = useState('')
  const [composing, setComposing] = useState(false)
  const field = useRef<HTMLTextAreaElement | null>(null)
  const list = useId()
  const [caret, setCaret] = useState(-1)
  const [highlight, setHighlight] = useState(0)
  const trigger = caret < 0 || composing || props.disabled ? undefined : triggerAt(draft, caret)
  const kind = trigger?.kind
  const query = trigger?.query
  const [debounced, setDebounced] = useState<string>()
  useEffect(() => {
    setHighlight(0)
    if (kind === 'command' || !kind) return
    const timeout = window.setTimeout(() => setDebounced(query), 120)
    return () => window.clearTimeout(timeout)
  }, [kind, query])
  const search = useQuery({
    queryKey: ['engine-candidates', scope, kind, query],
    enabled: !props.ungrouped && !!kind && kind !== 'command' && query === debounced,
    queryFn: ({ signal }) => candidates(kind === 'file' ? 'file' : 'skill', query ?? '', signal),
    retry: false,
    gcTime: 30000,
  })
  const items: Suggestion[] = kind === 'command'
    ? commands.filter(name => name.startsWith(query ?? ''))
    : props.ungrouped ? [] : search.data ?? []
  const active = items[highlight] ? highlight : 0
  const activeId = trigger && items.length ? list + '-' + active : undefined
  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' })
  }, [activeId])

  function command(name: Command) {
    const action = commands.find(item => item === name)
    if (!action) return setError(chat.unavailableCommand)
    if (draft.files.length || draft.paths?.length || draft.references?.length || !/^\/[a-z]*$/.test(draft.text.trim())) return setError(chat.commandOnly)
    setCaret(-1)
    setError('')
    clear(draft)
    onCommand(action)
  }

  function submit() {
    const text = draft.text.trim()
    const name = knownCommands.find(name => text.split(/\s/, 1)[0] === '/' + name)
    if (name) return command(name)
    setError('')
    setCaret(-1)
    onSubmit()
  }

  function choose(item: Suggestion, complete = false) {
    if (!trigger) return
    if (typeof item === 'string' && !complete) return command(item)
    const { updated, caret: position } = typeof item === 'string'
      ? { updated: { ...draft, text: '/' + item }, caret: item.length + 1 }
      : insertReference(draft, trigger.start, caret, item)
    if (updated.text.length > maxLength || (updated.references?.length ?? 0) > 100) return setError(chat.limit(maxLength))
    setError('')
    setCaret(-1)
    save(updated)
    const node = field.current
    window.requestAnimationFrame(() => {
      if (!node?.isConnected || node.value !== updated.text) return
      node.focus()
      node.setSelectionRange(position, position)
      setCaret(-1)
    })
  }

  function select(node: HTMLTextAreaElement) {
    field.current = node
    setCaret(node.selectionStart === node.selectionEnd ? node.selectionStart : -1)
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!trigger || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setCaret(-1)
    }
    if (items.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      setHighlight((active + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length)
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && items[active]) {
      event.preventDefault()
      if (!event.repeat) choose(items[active], event.key === 'Tab')
    } else if (event.key === 'Enter' && kind !== 'command' && !props.ungrouped && search.isPending) {
      event.preventDefault()
    }
  }

  return <>
    <ErrorBox error={error} />
    <div className="runtime-completion">
      {trigger && (kind !== 'command' || items.length > 0) && <div id={list} role="listbox"
        aria-label={chat.suggestions} className="runtime-suggestions">
        {items.map((item, index) => <Button key={index} type="button" tabIndex={-1} role="option"
          id={list + '-' + index} aria-selected={active === index} variant="ghost"
          onMouseDown={event => event.preventDefault()} onClick={() => choose(item)}>
          <strong>{optionName(item)}</strong><small>{optionDescription(item)}</small>
        </Button>)}
        {!items.length && <p role="status">{props.ungrouped ? chat.needProject : search.isPending ? copy.loading : search.error?.message ??
          (kind === 'skill' ? chat.noSkills : chat.emptyCandidate)}</p>}
      </div>}
      {!!draft.references?.length && <div className="runtime-references">
        {draft.references.map(ref => <Button variant="soft" type="button" size="1" key={ref.start}
          title={chat.unlink(referenceLabel(ref))} aria-label={chat.unlink(referenceLabel(ref))}
          onClick={() => save({ ...draft, references: draft.references?.filter(item => item !== ref) })}>
          <span>{referenceLabel(ref)}</span><X size={13} />
        </Button>)}
      </div>}
      <PromptInput key={scope} {...props} maxLength={maxLength} value={draft.text} files={draft.files}
        paths={draft.paths} onPathsChange={paths => save({ ...draft, paths })}
        onValueChange={(text, node, caret) => {
          setError('')
          if (caret !== undefined) setCaret(-1)
          else if (!composing) select(node)
          save(editText(draft, text, caret ?? node.selectionStart))
        }}
        suggestions={{
          onCompositionStart: () => setComposing(true),
          onCompositionEnd: event => { setComposing(false); select(event.currentTarget) },
          onSelect: event => { if (!composing) select(event.currentTarget) },
          onBlur: () => setCaret(-1), onKeyDown,
          'aria-autocomplete': 'list', 'aria-controls': trigger && (kind !== 'command' || items.length > 0) ? list : undefined,
          'aria-activedescendant': activeId,
        }}
        onSubmit={submit} />
    </div>
  </>
}
