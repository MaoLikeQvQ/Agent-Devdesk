import { Badge, Button, ContextMenu, Dialog, IconButton, Select } from '@radix-ui/themes'
import { CircleAlert, LoaderCircle, X } from 'lucide-react'
import type { ReactElement, ReactNode } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { copy, statusLabel } from '../i18n/zh-CN'
import type { TaskStatus } from '../api/types'
import { desktop } from '../platform/desktop'

export function DesktopContextMenu({ children, actions, label }: {
  children: ReactElement
  actions: { label: string; icon: ReactNode; onSelect: () => void }[]
  label: string
}) {
  if (!desktop.available()) return children
  return <ContextMenu.Root>
    <ContextMenu.Trigger>{children}</ContextMenu.Trigger>
    <ContextMenu.Content aria-label={label}>
      {actions.map(action => <ContextMenu.Item key={action.label} onSelect={action.onSelect}>
        {action.icon}{action.label}
      </ContextMenu.Item>)}
    </ContextMenu.Content>
  </ContextMenu.Root>
}

function statusTone(status: TaskStatus) {
  if (status === 'failed' || status === 'interrupted') return 'risk'
  if (status === 'review' || status === 'ready') return 'waiting'
  if (status === 'delivered') return 'done'
  if (status === 'draft') return 'idle'
  return 'running'
}

export function Status({ status }: { status: TaskStatus }) {
  return <Badge variant="soft" className={'status status-' + statusTone(status)}><span aria-hidden="true" />{statusLabel[status]}</Badge>
}

export function Loading({ label = copy.loading }: { label?: string }) {
  return <div className="inline-state" role="status"><LoaderCircle className="spinner" size={17} />{label}</div>
}

export function ErrorBox({ error, retry }: { error: unknown; retry?: () => void }) {
  if (!error) return null
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : copy.genericError
  return (
    <div className="error-box" role="alert">
      <CircleAlert size={17} aria-hidden="true" />
      <span>{message}</span>
      {retry && <Button type="button" variant="outline" className="button button-small" onClick={retry}>{copy.retry}</Button>}
    </div>
  )
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title?: string; children?: ReactNode }) {
  return (
    <div className="empty">
      {icon && <span className="empty-icon">{icon}</span>}
      {title && <p>{title}</p>}
      {children}
    </div>
  )
}

export function Modal({ title, onClose, className, children }: { title: string; onClose: () => void; className?: string; children: ReactNode }) {
  return <Dialog.Root open onOpenChange={(open) => { if (!open) onClose() }}>
    <Dialog.Content className={className ? `modal ${className}` : 'modal'} aria-describedby={undefined}>
      <div className="modal-heading">
        <Dialog.Title>{title}</Dialog.Title>
        <Dialog.Close><IconButton variant="ghost" aria-label={copy.close}><X size={18} /></IconButton></Dialog.Close>
      </div>
      {children}
    </Dialog.Content>
  </Dialog.Root>
}

export function Choice({ label, value, onChange, options, placeholder, disabled }: {
  label: string
  value: string
  onChange: (value: string) => void
  options: readonly [string, string][]
  placeholder?: string
  disabled?: boolean
}) {
  return <Select.Root value={placeholder && !value ? '' : 'value:' + value} onValueChange={(next) => onChange(next.slice(6))} disabled={disabled} size="2">
    <Select.Trigger aria-label={label} placeholder={placeholder} />
    <Select.Content>{options.map(([id, text]) => <Select.Item key={id} value={'value:' + id}>{text}</Select.Item>)}</Select.Content>
  </Select.Root>
}

// 流式更新时保留表格节点，避免重挂载改变会话和表格的滚动位置。
const markdownComponents: Components = {
  a: ({ children, href }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
  img: ({ alt }) => <span>{alt}</span>,
  table: ({ node: _node, ...props }) => <div className="markdown-table-scroll"><table {...props} /></div>,
}

export function MarkdownBody({ children }: { children: string }) {
  return <div className="markdown"><Markdown remarkPlugins={[remarkGfm]} components={markdownComponents}>{children}</Markdown></div>
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return <label className="form-field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>
}

export function LoadingLabel({ pending, children }: { pending: boolean; children: ReactNode }) {
  return <>{pending && <LoaderCircle className="spinner" size={16} />}{pending ? copy.working : children}</>
}
