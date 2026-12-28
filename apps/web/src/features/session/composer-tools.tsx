import { Button } from '@radix-ui/themes'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { composerToolsCopy as t } from './composer-tools-zh-CN'
import './composer-tools.css'

type Props = { pi: ReactNode; media: ReactNode; terminal?: ReactNode; privacy: ReactNode }

export function ComposerTools({ pi, media, terminal, privacy }: Props) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const id = useId()
  const Chevron = open ? ChevronDown : ChevronUp

  function escape(event: KeyboardEvent<HTMLElement>) {
    // Portalled dialogs own their Escape and focus restoration.
    if (!open || event.key !== 'Escape' || event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return
    event.preventDefault()
    event.stopPropagation()
    setOpen(false)
    trigger.current?.focus()
  }

  return <>
    <Button ref={trigger} type="button" variant="ghost" className="composer-tools-toggle"
      aria-expanded={open} aria-controls={id} onClick={() => setOpen(previous => !previous)} onKeyDown={escape}>
      {t.tools}<Chevron size={14} aria-hidden="true" />
    </Button>
    <div id={id} role="group" aria-label={t.tools} className="composer-tools-row" hidden={!open}
      onFocus={event => {
        // Media approval can open in a portal while folded. Reveal its trigger
        // so Radix has a visible focus target when that dialog closes.
        if (!open && !event.currentTarget.contains(event.target)) setOpen(true)
      }}
      onKeyDown={escape} onSubmit={event => event.stopPropagation()}>
      <label>{pi}{t.pi}</label>
      <label>{media}{t.media}</label>
      {terminal && <label>{terminal}{t.terminal}</label>}
      <label>{privacy}{t.privacy}</label>
    </div>
  </>
}
