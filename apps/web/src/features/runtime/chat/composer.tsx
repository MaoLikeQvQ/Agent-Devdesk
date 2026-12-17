import { Button, DropdownMenu } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, X } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { ChatSession, Snapshot } from '@agent-devdesk/contracts/engine/contracts.js'
import { attachmentKind, attachmentLimits } from '@agent-devdesk/contracts/engine/chat.js'
import type { EngineProject } from '../../../engine'
import { copy } from '../../../shared/i18n/zh-CN'
import { ErrorBox, Modal } from '../../../shared/ui/ui'
import type { Draft } from '../../session/drafts'
import { PromptInput } from '../../session/prompt-input'
import { availableCommands, commands, editText, insertReference, referenceLabel, triggerAt, type Candidate, type Command } from './references'
import { SessionList } from './session-list'
import { useRuntimeDraft } from './use-runtime-draft'
import { chat } from './zh-CN'

type Props = {
  project: EngineProject
  snapshot: Snapshot
  draftKey: string
  session: ChatSession
  model?: string
  running: boolean
  pending: boolean
  onStop?: () => void
  onNew: () => void
  onModel: () => void
  onSession: (id: string) => void
  send: (draft: Draft, clear: () => void) => void
}

function validateFiles(files: File[]) {
  if (files.length > attachmentLimits.count || files.reduce((sum, file) => sum + file.size, 0) > attachmentLimits.totalBytes)
    return chat.attachments
  for (const file of files) {
    const kind = attachmentKind(file.name, file.type)
    if (!kind) return chat.unsupported(file.name)
    if (file.size > (kind === 'image' ? attachmentLimits.imageBytes : attachmentLimits.textBytes)) return chat.attachments
  }
  return ''
}

type Suggestion = Command | Candidate
const optionName = (item: Suggestion) => typeof item === 'string' ? '/' + item : item.name
const optionDescription = (item: Suggestion) => typeof item === 'string' ? chat.command[item] : 'path' in item ? item.path : item.description

export function Composer({ project, snapshot, session, model, running, pending, draftKey, send, onStop, onNew, onSession, onModel }: Props) {
  const main = session.target === 'main'
  const role = main ? 'Main' : 'TaskLead'
  const { draft, save, clear, warning } = useRuntimeDraft(draftKey)
  const [error, setError] = useState('')
  const [resume, setResume] = useState(false)
  const [thinking, setThinking] = useState(false)
  const cache = useQueryClient()
  const settingsKey = ['runtime-settings', project.id, project.runtimeId, 'thinking', 'main']
  const settings = useQuery({
    queryKey: settingsKey, queryFn: ({ signal }) => project.mainSettings(signal), enabled: main, retry: false,
  })
  const change = useMutation({
    mutationFn: project.setMainThinking,
    onSuccess: result => cache.setQueryData(settingsKey, result),
  })

  const field = useRef<HTMLTextAreaElement | null>(null)
  const list = useId()
  const [caret, setCaret] = useState(-1)
  const [highlight, setHighlight] = useState(0)
  const trigger = caret < 0 ? undefined : triggerAt(draft, caret)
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
    queryKey: ['engine-candidates', project.id, project.runtimeId, session.id, kind, query],
    enabled: !!kind && kind !== 'command' && query === debounced,
    queryFn: ({ signal }) => project.session(session.id).candidates(kind === 'file' ? 'file' : 'skill', query ?? '', signal),
    retry: false,
    gcTime: 30000,
  })
  const items: Suggestion[] = kind === 'command'
    ? availableCommands(main).filter(name => name.startsWith(query ?? ''))
    : search.data ?? []
  const active = items[highlight] ? highlight : 0
  const activeId = trigger && items.length ? list + '-' + active : undefined
  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' })
  }, [activeId])

  function command(name: Command) {
    if (!availableCommands(main).includes(name)) return setError(chat.mainOnly)
    if (draft.files.length || draft.references?.length || !/^\/[a-z]*$/.test(draft.text.trim())) return setError(chat.commandOnly)
    setCaret(-1)
    setError('')
    clear(draft)
    if (name === 'new') onNew()
    if (name === 'model') onModel()
    if (name === 'resume') setResume(true)
    if (name === 'thinking') setThinking(true)
  }

  function submit() {
    const text = draft.text.trim()
    const name = commands.find(name => text.split(/\s/, 1)[0] === '/' + name)
    if (name) return command(name)
    setError('')
    setCaret(-1)
    send(draft, () => clear(draft))
  }

  function choose(item: Suggestion, complete = false) {
    if (!trigger) return
    if (typeof item === 'string' && !complete) return command(item)
    const { updated, caret: position } = typeof item === 'string'
      ? { updated: { ...draft, text: '/' + item }, caret: item.length + 1 }
      : insertReference(draft, trigger.start, caret, item)
    if (updated.text.length > 50000 || (updated.references?.length ?? 0) > 100) return setError(chat.limit)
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
    } else if (event.key === 'Enter' && kind !== 'command' && search.isPending) {
      event.preventDefault()
    }
  }

  const current = settings.data
  const level = current?.effectiveThinkingLevel
  const control = main && <DropdownMenu.Root open={thinking} onOpenChange={setThinking}>
    <DropdownMenu.Trigger>
      <Button type="button" variant="ghost" className="composer-model" disabled={pending || change.isPending}
        title={chat.thinkingScope} aria-label={copy.thinking + (level ? ' · ' + copy.thinkingLevels[level] : '')}>
        <span>{model ?? copy.thinking}</span>{level && <small>{copy.thinkingLevels[level]}</small>}<ChevronDown size={13} />
      </Button>
    </DropdownMenu.Trigger>
    <DropdownMenu.Content align="end" side="top" className="composer-menu">
      <DropdownMenu.Label>{chat.thinkingScope}</DropdownMenu.Label>
      {current?.availableThinkingLevels.length ? <DropdownMenu.RadioGroup value={current.thinkingLevel}
        onValueChange={value => {
          const selected = current.availableThinkingLevels.find(level => level === value)
          if (selected && selected !== current.thinkingLevel) change.mutate(selected)
        }}>
        {current.availableThinkingLevels.map(level => <DropdownMenu.RadioItem key={level} value={level}>
          {copy.thinkingLevels[level]}
        </DropdownMenu.RadioItem>)}
      </DropdownMenu.RadioGroup> : <DropdownMenu.Label>{current?.reason || (settings.isPending ? copy.loading : chat.thinkingUnavailable)}</DropdownMenu.Label>}
      <DropdownMenu.Separator />
      <DropdownMenu.Item onSelect={onModel}>{chat.command.model}</DropdownMenu.Item>
    </DropdownMenu.Content>
  </DropdownMenu.Root>

  return <>
    {resume && <Modal title={chat.resume} onClose={() => setResume(false)}>
      <div className="runtime-resume">
        <SessionList sessions={snapshot.sessions} active={session.id} busy={snapshot.busySessionIds}
          onSession={id => { setResume(false); onSession(id) }} />
      </div>
    </Modal>}
    {warning && <p className="composer-error" role="status">{warning}</p>}
    <ErrorBox error={error || change.error} />
    {main && <ErrorBox error={settings.error} retry={() => void settings.refetch()} />}
    <div className="runtime-completion">
      {trigger && (kind !== 'command' || items.length > 0) && <div id={list} role="listbox"
        aria-label={chat.suggestions} className="runtime-suggestions">
        {items.map((item, index) => <Button key={index} type="button" tabIndex={-1} role="option"
          id={list + '-' + index} aria-selected={active === index} variant="ghost"
          onMouseDown={event => event.preventDefault()} onClick={() => choose(item)}>
          <strong>{optionName(item)}</strong><small>{optionDescription(item)}</small>
        </Button>)}
        {!items.length && <p>{search.isPending ? copy.loading : search.error?.message ??
          (kind === 'skill' ? chat.noSkills : chat.emptyCandidate)}</p>}
      </div>}
      {!!draft.references?.length && <div className="runtime-references">
        {draft.references.map(ref => <Button variant="soft" type="button" size="1" key={ref.start}
          title={chat.unlink(referenceLabel(ref))} aria-label={chat.unlink(referenceLabel(ref))}
          onClick={() => save({ ...draft, references: draft.references?.filter(item => item !== ref) })}>
          <span>{referenceLabel(ref)}</span><X size={13} />
        </Button>)}
      </div>}
      <PromptInput autoFocus maxLength={50000} value={draft.text} files={draft.files}
        onValueChange={(text, node) => {
          setError('')
          select(node)
          save(editText(draft, text, node.selectionStart))
        }}
        suggestions={{
          onSelect: event => select(event.currentTarget), onBlur: () => setCaret(-1), onKeyDown,
          'aria-autocomplete': 'list', 'aria-controls': trigger && (kind !== 'command' || items.length > 0) ? list : undefined,
          'aria-activedescendant': activeId,
        }}
        onFilesChange={files => {
          const error = validateFiles(files)
          setError(error)
          if (!error) save({ ...draft, files })
        }}
        disabled={pending} label={chat.receiver(role)} placeholder={chat.placeholder(role)} onSubmit={submit}
        attachmentLimits={{ ...attachmentLimits, message: chat.attachments }}
        access={main ? chat.mainAccess : undefined} sessionModel={control}
        extra={!main && <small>{running ? chat.pause : model}</small>}
        queue={!!onStop} onStop={onStop} />
    </div>
  </>
}
