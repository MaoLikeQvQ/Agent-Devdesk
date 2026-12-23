// Prompt Kit Prompt Input and ChatGPT example, adapted for Radix Themes. See THIRD_PARTY_NOTICES.md.
import { Button, IconButton, Popover, TextArea, Tooltip } from '@radix-ui/themes'
import { ArrowUp, Plus, ShieldCheck, Square } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type TextareaHTMLAttributes } from 'react'
import { copy } from '../../shared/i18n/zh-CN'
import { desktop } from '../../shared/platform/desktop'
import type { PrivacyScope } from '@agent-devdesk/contracts'
import { PiButton } from '../pi'
import { SessionMedia } from '../media'
import { PrivacyDialog } from './privacy-dialog'
import { privacyCopy } from './privacy-zh-CN'
import { DraftAttachments } from './attachments'
import { TerminalButton } from '../terminal'

const defaultLimits = { count: 8, totalBytes: 12 * 1024 * 1024, message: copy.attachmentLimits }

function adjustHeight(field: HTMLTextAreaElement) {
  const wrapper = field.parentElement
  if (!wrapper) return
  // 测量时保留原有占位，避免临时缩短输入框改变消息列表的滚动位置。
  wrapper.style.height = wrapper.offsetHeight + 'px'
  field.style.flex = 'none'
  field.style.height = 'auto'
  field.style.height = Math.min(field.scrollHeight, 176) + 'px'
  field.style.flex = ''
  wrapper.style.height = ''
}

type PromptInputProps = {
  value: string
  privacyScope?: PrivacyScope
  files: File[]
  onFilesChange: (files: File[]) => void
  onValueChange: (value: string, field: HTMLTextAreaElement, caret?: number) => void
  suggestions?: Pick<TextareaHTMLAttributes<HTMLTextAreaElement>,
    'onSelect' | 'onBlur' | 'onKeyDown' | 'onCompositionStart' | 'onCompositionEnd' | 'aria-controls' | 'aria-activedescendant' | 'aria-autocomplete'>
  onSubmit: () => void
  onStop?: () => void
  queue?: boolean
  disabled: boolean
  label: string
  placeholder: string
  sessionModel?: ReactNode
  attachmentLimits?: { count: number; totalBytes: number; message: string }
  access?: { label: string; hint: string }
  accessControl?: ReactNode
  ungrouped?: boolean
  maxLength?: number
  autoFocus?: boolean
}

export function PromptInput({ value, privacyScope, files, onFilesChange, onValueChange, onSubmit, onStop, queue, disabled, label, sessionModel, ungrouped, maxLength = 32000, attachmentLimits = defaultLimits, access, accessControl, suggestions, ...props }: PromptInputProps) {
  const { count: maxFiles, totalBytes: maxBytes, message: limitMessage } = attachmentLimits
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const form = useRef<HTMLFormElement>(null)
  const privacyTrigger = useRef<HTMLButtonElement>(null)
  const [privacyOpen, setPrivacyOpen] = useState(false)
  const [reading, setReading] = useState(false)
  const canSend = !disabled && !reading && (!!value.trim() || files.length > 0)
  const fileInput = useRef<HTMLInputElement>(null)
  const [fileError, setFileError] = useState('')
  const composing = useRef(false)
  const stopping = !!onStop && (!queue || !canSend)
  const action = stopping ? copy.stop : queue ? copy.queue : copy.submit
  const refocus = useRef(!!props.autoFocus && !!disabled)

  useLayoutEffect(() => {
    if (!disabled && refocus.current) {
      if (document.activeElement === document.body) textareaRef.current?.focus()
      refocus.current = false
    }
  }, [disabled])

  useLayoutEffect(() => {
    const field = textareaRef.current
    if (!field) return
    if (!composing.current) return adjustHeight(field)
    const frame = requestAnimationFrame(() => adjustHeight(field))
    return () => cancelAnimationFrame(frame)
  }, [value, props.placeholder])

  useLayoutEffect(() => {
    const field = textareaRef.current
    if (!field) return
    let width = field.clientWidth
    let frame = 0
    const observer = new ResizeObserver(() => {
      if (width === field.clientWidth) return
      width = field.clientWidth
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => adjustHeight(field))
    })
    observer.observe(field, { box: 'border-box' })
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [])

  function addFiles(incoming: File[]) {
    if (!incoming.length || disabled || reading) return
    const next = files.concat(incoming)
    if (next.length > maxFiles || next.reduce((sum, file) => sum + file.size, 0) > maxBytes) return setFileError(limitMessage)
    const empty = incoming.find(file => !file.size)
    if (empty) return setFileError(copy.attachmentError(empty.name))
    setFileError('')
    onFilesChange(next)
    textareaRef.current?.focus()
  }

  useEffect(() => {
    const node = form.current
    if (!node || !desktop.available() || disabled || reading) return
    async function drop(event: Event) {
      const paths = (event as CustomEvent<string[]>).detail
      if (files.length + paths.length > maxFiles) return setFileError(limitMessage)
      setReading(true)
      let remaining = maxBytes - files.reduce((sum, file) => sum + file.size, 0)
      let name = ''
      try {
        const incoming: File[] = []
        for (const path of paths) {
          name = path.split(/[/\\]/).pop() ?? ''
          const bytes = await desktop.readDroppedFile(path)
          remaining -= bytes.byteLength
          if (remaining < 0) return setFileError(limitMessage)
          incoming.push(new File([bytes], name))
        }
        addFiles(incoming)
      } catch (error) {
        setFileError(typeof error === 'string' ? error : copy.attachmentError(name))
      } finally { setReading(false) }
    }
    node.addEventListener('attachment-drop', drop)
    return () => node.removeEventListener('attachment-drop', drop)
  }, [disabled, reading, files, onFilesChange, maxFiles, maxBytes, limitMessage])

  function submit() {
    if (!canSend || stopping) return
    refocus.current = true
    onSubmit()
  }

  return <>
  <form ref={form} className="composer" data-drop-label={copy.dropFiles}
    onPaste={event => {
      if (!event.clipboardData.files.length) return
      event.preventDefault()
      addFiles(Array.from(event.clipboardData.files))
    }}
    onDragOver={event => {
      if (!event.dataTransfer.types.includes('Files')) return
      event.preventDefault()
      event.dataTransfer.dropEffect = disabled || reading ? 'none' : 'copy'
      event.currentTarget.toggleAttribute('data-dragging', !disabled && !reading)
    }}
    onDragLeave={event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) event.currentTarget.removeAttribute('data-dragging')
    }}
    onDrop={event => {
      event.currentTarget.removeAttribute('data-dragging')
      if (!event.dataTransfer.types.includes('Files')) return
      event.preventDefault()
      event.stopPropagation()
      addFiles(Array.from(event.dataTransfer.files))
    }}
    onSubmit={event => { event.preventDefault(); submit() }}
    onClick={event => {
      const target = event.target as Element
      if (event.currentTarget.contains(target) && !target.closest('button, input, a')) textareaRef.current?.focus()
    }}>
    <DraftAttachments files={files} disabled={disabled || reading} remove={index => {
      setFileError('')
      onFilesChange(files.filter((_, i) => i !== index))
      textareaRef.current?.focus()
    }} />
    {fileError && <p role="alert" className="composer-error">{fileError}</p>}
    <TextArea {...props} {...suggestions} maxLength={maxLength} aria-description={copy.messageHint} aria-label={label} ref={textareaRef} rows={1} value={value} disabled={disabled}
      onCompositionStart={event => { composing.current = true; suggestions?.onCompositionStart?.(event) }}
      onCompositionEnd={event => { composing.current = false; suggestions?.onCompositionEnd?.(event) }}
      onChange={event => { setFileError(''); onValueChange(event.target.value, event.currentTarget) }}
      onKeyDown={event => {
        if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
        suggestions?.onKeyDown?.(event)
        if (event.defaultPrevented || event.key !== 'Enter' || event.shiftKey || event.altKey) return
        if (!suggestions && (event.ctrlKey || event.metaKey)) return
        event.preventDefault()
        if (!event.repeat) submit()
      }} />
    <div className="composer-actions">
      <input hidden multiple type="file" ref={fileInput} onChange={event => {
        addFiles(Array.from(event.target.files ?? []))
        event.target.value = ''
      }} />
      <Tooltip content={copy.addAttachments}>
        <IconButton type="button" variant="ghost" aria-label={copy.addAttachments} disabled={disabled || reading}
          onClick={() => fileInput.current?.click()}><Plus size={19} /></IconButton>
      </Tooltip>
      {privacyScope && <PiButton key={privacyScope.sessionId} scope={privacyScope} />}
      {privacyScope && <SessionMedia scope={privacyScope} />}
      {privacyScope?.projectId && <TerminalButton scope={privacyScope} disabled={disabled || reading} draft={value}
        maxLength={maxLength} onDraft={next => {
          const field = textareaRef.current
          if (!field) return
          onValueChange(next, field, next.length)
          requestAnimationFrame(() => { field.focus(); field.setSelectionRange(next.length, next.length) })
        }} />}
      {privacyScope && <Tooltip content={privacyCopy.title}>
        <IconButton ref={privacyTrigger} type="button" variant="ghost" aria-label={privacyCopy.title} aria-haspopup="dialog" onClick={() => setPrivacyOpen(true)}>
          <ShieldCheck size={16} />
        </IconButton>
      </Tooltip>}
      {accessControl ?? (!ungrouped && <Popover.Root>
        <Popover.Trigger>
          <Button type="button" variant="ghost" className="composer-access">{access?.label ?? (sessionModel ? copy.readOnly : copy.taskAccess)}</Button>
        </Popover.Trigger>
        <Popover.Content side="top" align="start" maxWidth="280px" size="1">
          <p>{access?.hint ?? (sessionModel ? copy.readOnlyHint : copy.taskAccessHint)}</p>
        </Popover.Content>
      </Popover.Root>)}
      {sessionModel}
      {queue && !stopping && onStop && <IconButton type="button" variant="ghost" aria-label={copy.stop} onClick={onStop}><Square size={12} fill="currentColor" /></IconButton>}
      <Tooltip content={action}>
        <IconButton className="composer-send" type={stopping ? 'button' : 'submit'} aria-label={action} onClick={stopping ? onStop : undefined}
          disabled={stopping ? disabled : !canSend}>
          {stopping ? <Square size={13} fill="currentColor" /> : <ArrowUp size={18} />}
        </IconButton>
      </Tooltip>
    </div>
  </form>
  {privacyOpen && privacyScope && <PrivacyDialog scope={privacyScope} initial={value} onClose={() => {
    setPrivacyOpen(false)
    requestAnimationFrame(() => privacyTrigger.current?.focus())
  }} />}
  </>
}
