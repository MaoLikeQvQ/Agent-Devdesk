import { Button, DropdownMenu } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import type { ChatSession, Snapshot } from '@agent-devdesk/contracts/engine/contracts.js'
import { attachmentKind, attachmentLimits } from '@agent-devdesk/contracts/engine/chat.js'
import type { EngineProject } from '../../../engine'
import { copy } from '../../../shared/i18n/zh-CN'
import { ErrorBox, Modal } from '../../../shared/ui/ui'
import type { Draft } from '../../session/drafts'
import { SuggestedPrompt } from './suggested-prompt'
import { availableCommands, type ContextCommand, type Command } from './references'
import { SessionList } from './session-list'
import { useRuntimeDraft } from './use-runtime-draft'
import { chat } from './zh-CN'

type Props = {
  project: EngineProject
  snapshot: Snapshot
  draftKey: string
  session: ChatSession
  model?: string | null
  pending: boolean
  accessControl: ReactNode
  onStop?: () => void
  onContext: (action: ContextCommand) => void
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

export function Composer({ project, snapshot, session, model, pending, accessControl, draftKey, send, onStop, onContext, onNew, onSession, onModel }: Props) {
  const role = 'Main'
  const { draft, save, clear, warning } = useRuntimeDraft(draftKey)
  const [error, setError] = useState('')
  const [resume, setResume] = useState(false)
  const [thinking, setThinking] = useState(false)
  const cache = useQueryClient()
  const settingsKey = ['runtime-settings', project.id, project.runtimeId, 'thinking', 'main']
  const settings = useQuery({
    queryKey: settingsKey, queryFn: ({ signal }) => project.mainSettings(signal), retry: false,
  })
  const change = useMutation({
    mutationFn: project.setMainThinking,
    onSuccess: result => cache.setQueryData(settingsKey, result),
  })

  function command(name: Command) {
    if (name === 'new') onNew()
    else if (name === 'model') onModel()
    else if (name === 'resume') setResume(true)
    else if (name === 'thinking') setThinking(true)
    else onContext(name)
  }

  const current = settings.data
  const level = current?.effectiveThinkingLevel
  const control = model === null && !thinking
    ? <Button type="button" variant="ghost" className="composer-model" onClick={onModel}>{copy.chooseModel}</Button>
    : <DropdownMenu.Root open={thinking} onOpenChange={setThinking}>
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
    <ErrorBox error={settings.error} retry={() => void settings.refetch()} />
    <SuggestedPrompt autoFocus maxLength={50000} draft={draft} save={save} clear={clear}
      privacyScope={{ projectId: project.id, runtimeId: project.runtimeId, sessionId: session.id }}
      scope={project.runtimeId + '/' + draftKey} commands={availableCommands(true)} onCommand={command}
      candidates={(kind, query, signal) => project.session(session.id).candidates(kind, query, signal)}
      onFilesChange={files => {
        const error = validateFiles(files)
        setError(error)
        if (!error) save({ ...draft, files })
      }}
      disabled={pending} label={chat.receiver(role)} placeholder={chat.placeholder(role)} onSubmit={() => send(draft, () => clear(draft))}
      attachmentLimits={{ ...attachmentLimits, message: chat.attachments }}
      accessControl={accessControl} sessionModel={control}
      queue={!!onStop} onStop={onStop} />
  </>
}
