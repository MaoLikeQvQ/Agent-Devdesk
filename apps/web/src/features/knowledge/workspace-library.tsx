import type { Project } from '@agent-devdesk/contracts'
import { api } from '../../shared/api/client'
import { copy } from '../../shared/i18n/zh-CN'
import { Choice } from '../../shared/ui/ui'
import type { ProjectView } from '../runtime/knowledge/common'
import { t } from '../runtime/knowledge/zh-CN'
import { useUi } from '../workbench/workbench-state'

export function workspaceLibrary(projectId: string | null): ProjectView['project'] {
  return {
    id: projectId ?? 'ungrouped', ungrouped: projectId === null,
    knowledge: api.engine.workspaceKnowledge(projectId), models: api.engine.models,
  }
}

// 图谱和设置共用选择，不切换聊天所在项目。null 明确表示未分组。
export function useKnowledgeScope(projects: Project[], initial: string | null, overview = false) {
  const selected = useUi(state => state.knowledgeScope)
  const id = selected === undefined || (selected === 'overview' && !overview) ? initial : selected
  if (overview && id === 'overview') return id
  return projects.some(p => p.id === id) ? id : null
}

export function KnowledgeScope({ projects, projectId, overview }: {
  projects: Project[]
  projectId: string | null
  overview?: boolean
}) {
  const options: [string, string][] = [['', copy.ungrouped], ...projects.map((p): [string, string] => [p.id, p.name])]
  if (overview) options.unshift(['overview', t.allRoleMemories])
  return <Choice label={t.libraryScope} value={projectId ?? ''} options={options}
    onChange={id => useUi.setState({ knowledgeScope: id || null })} />
}
