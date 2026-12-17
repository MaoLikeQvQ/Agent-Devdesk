import { Button, Popover } from '@radix-ui/themes'
import { Check } from 'lucide-react'
import { useEffect, useState } from 'react'
import { copy } from '../../shared/i18n/zh-CN'

export type ApprovalMode = 'ask' | 'smart' | 'full'

const modes: readonly ApprovalMode[] = ['ask', 'smart', 'full']
const storagePrefix = 'agent-devdesk:approval-mode:'
const defaultModeKey = 'agent-devdesk:approval-mode:default'

function readApprovalMode(sessionId: string): ApprovalMode {
  try {
    const raw = window.localStorage.getItem(storagePrefix + sessionId) ?? window.localStorage.getItem(defaultModeKey)
    if (raw === 'ask' || raw === 'smart' || raw === 'full') return raw
  } catch {
    // 忽略本地存储受限异常
  }
  return 'ask'
}

export function useSessionApprovalMode(sessionId: string): [ApprovalMode, (next: ApprovalMode) => void] {
  const [mode, setModeState] = useState<ApprovalMode>(() => readApprovalMode(sessionId))

  useEffect(() => {
    setModeState(readApprovalMode(sessionId))
  }, [sessionId])

  function setMode(next: ApprovalMode) {
    setModeState(next)
    try {
      window.localStorage.setItem(storagePrefix + sessionId, next)
      window.localStorage.setItem(defaultModeKey, next)
    } catch {
      // 忽略本地存储受限异常
    }
  }

  return [mode, setMode]
}

export function SessionAccessMode({ value, onChange, disabled }: {
  value: ApprovalMode
  onChange: (next: ApprovalMode) => void
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [showMore, setShowMore] = useState(false)
  const current = copy.approvalOptions[value]

  return <Popover.Root open={open} onOpenChange={next => { setOpen(next); if (!next) setShowMore(false) }}>
    <Popover.Trigger>
      <Button
        type="button"
        variant="ghost"
        disabled={disabled}
        className={'composer-access-trigger' + (value === 'full' ? ' is-full' : '')}
        aria-label={copy.approvalPanelTitle + ' · ' + current.title}
      >
        {current.trigger}
      </Button>
    </Popover.Trigger>

    <Popover.Content side="top" align="start" sideOffset={10} className="composer-access-popover">
      <header className="access-popover-head">
        <span>{copy.approvalPanelTitle}</span>
        <button
          type="button"
          className="access-learn-more"
          aria-expanded={showMore}
          onClick={() => setShowMore(prev => !prev)}
        >
          {copy.approvalLearnMore}
        </button>
      </header>

      {showMore && <p className="access-more-hint">{copy.approvalLearnMoreHint}</p>}

      <div className="access-option-list" role="radiogroup" aria-label={copy.approvalPanelTitle}>
        {modes.map(item => {
          const opt = copy.approvalOptions[item]
          const selected = item === value
          return <button
            type="button"
            key={item}
            role="radio"
            aria-checked={selected}
            className={'access-option-item' + (item === 'full' ? ' is-danger' : '') + (selected ? ' is-selected' : '')}
            onClick={() => {
              onChange(item)
              setOpen(false)
            }}
          >
            <div className="access-option-text">
              <strong>{opt.title}</strong>
              <small>{opt.description}</small>
            </div>
            {selected && <Check size={16} className="access-option-check" aria-hidden="true" />}
          </button>
        })}
      </div>
    </Popover.Content>
  </Popover.Root>
}
