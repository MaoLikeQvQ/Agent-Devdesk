import { Root, Trigger, Content } from '@animate-ui/react/primitives/radix-ui/collapsible'
import { ChevronRight } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import { useState, type ReactNode, type Ref } from 'react'
import './activity-disclosure.css'

export const activityOpenMs = 200

export function ThinkingLabel({ children }: { children: string }) {
  return <span role="status" className="thinking-label">{children}</span>
}

// 若用户已手动操作，则保留用户的选择，不随新事件反复展开和收起。
export function ActivityDisclosure({ label, className, children, autoOpen = false, onToggle, progress, triggerRef }: {
  triggerRef?: Ref<HTMLButtonElement>
  label: ReactNode
  progress?: (open: boolean) => ReactNode
  className: string
  children: ReactNode
  autoOpen?: boolean
  onToggle?: (open: boolean) => void
}) {
  const [manual, setManual] = useState<boolean>()
  const reduced = useReducedMotion()
  return <Root className={'activity-disclosure ' + className} open={manual ?? autoOpen} onOpenChange={open => { setManual(open); onToggle?.(open) }}>
    <Trigger ref={triggerRef} type="button" className="activity-toggle">
      {label}<ChevronRight className="activity-chevron" size={14} aria-hidden />
    </Trigger>
    {progress?.(manual ?? autoOpen)}
    <Content className="activity-body"
      transition={{ duration: reduced ? 0 : activityOpenMs / 1000, ease: [0.22, 0.8, 0.3, 1] }}
      exitTransition={{ duration: reduced ? 0 : 0.17, ease: [0.4, 0, 0.35, 1] }}>
      {children}
    </Content>
  </Root>
}
