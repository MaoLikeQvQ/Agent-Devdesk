import { Button, IconButton, Tooltip } from '@radix-ui/themes'
import { Columns3, FolderClosed, FolderTree, GitBranch, MessageSquare } from 'lucide-react'
import type { ReactNode } from 'react'
import { copy } from '../../shared/i18n/zh-CN'
import { desktop } from '../../shared/platform/desktop'
import { headerCopy } from './header-zh-CN'
import { SessionChangeSlot } from '../session/session-changes'

export function WorkspaceHeader({ toggle, title, icon, projectName, ungrouped, chooseProject, children }: {
  toggle: ReactNode
  title: string
  icon?: ReactNode
  projectName?: string
  ungrouped?: boolean
  chooseProject?: () => void
  children?: ReactNode
}) {
  return <header className="workspace-header" data-tauri-drag-region={desktop.dragRegion}>
    {toggle}
    <div className="workspace-title">{icon}<strong>{title}</strong></div>
    {chooseProject && <Button type="button" variant="soft" color="gray" className="workspace-project" onClick={chooseProject}>
      {ungrouped ? <MessageSquare size={15} /> : <FolderClosed size={15} />}
      <span>{ungrouped ? copy.ungrouped : projectName ?? copy.allProjects}</span>
    </Button>}
    {children && <div className="workspace-controls">{children}</div>}
  </header>
}

export type Panel = 'board' | 'evolution' | 'files'

export function PanelButtons({ active, toggle }: { active?: Panel | null; toggle: (panel: Panel) => void }) {
  const panels = [
    ['board', Columns3, copy.openBoard, copy.closeBoard],
    ['evolution', GitBranch, copy.openEvolution, copy.closeEvolution],
    ['files', FolderTree, copy.openProjectFiles, copy.closeProjectFiles],
  ] as const
  return <div className="workspace-side-group" role="group" aria-label={headerCopy.panels}>
    <SessionChangeSlot />
    {panels.map(([id, Icon, show, hide]) => {
      const label = active === id ? hide : show
      return <Tooltip key={id} content={label}>
        <IconButton type="button" variant="ghost" aria-label={label} aria-pressed={active === id} onClick={() => toggle(id)}>
          <Icon size={16} aria-hidden="true" />
          <span className="workspace-panel-label">{headerCopy[id]}</span>
        </IconButton>
      </Tooltip>
    })}
  </div>
}
