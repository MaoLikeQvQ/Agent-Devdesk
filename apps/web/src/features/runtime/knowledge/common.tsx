import type { Role } from '@agent-devdesk/contracts/engine/contracts.js'
import type { KnowledgeStatus } from '@agent-devdesk/contracts/engine/knowledge.js'
import { Checkbox } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { EngineProject } from '../../../engine'
import type { WorkspaceView } from '../views/navigation'
import { t as labels } from '../settings/zh-CN'
import { t } from './zh-CN'

type Library = Pick<EngineProject, 'id' | 'knowledge' | 'models'> & { runtimeId?: string; ungrouped?: boolean }
export type ProjectView = {
  project: Library
  snapshot: { tasks: { id: string; title: string }[]; sessions: { id: string; archived?: boolean }[] }
  go: (view: WorkspaceView) => void
}
export type Panel = { project: Library; status: KnowledgeStatus }
export const libraryKey = (project: Library) => ['runtime-knowledge', project.id, project.runtimeId]

export function useLibraryStatus(project: Library) {
  return useQuery({
    queryKey: [...libraryKey(project), 'status'],
    queryFn: ({ signal }) => project.knowledge.status(signal),
    refetchInterval: 5000, gcTime: 0, retry: false,
  })
}

export function useUpdate<T>(project: Library, mutate: (input: T) => Promise<KnowledgeStatus>, done?: () => void) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: mutate,
    onSuccess: async status => {
      const key = [...libraryKey(project), 'status']
      await client.cancelQueries({ queryKey: key })
      client.setQueryData(key, status)
      done?.()
    },
  })
}

export function Roles({ roles, change, ungrouped }: { roles: Role[]; change: (roles: Role[]) => void; ungrouped?: boolean }) {
  const options: Role[] = ungrouped ? ['main'] : ['main', 'taskLead', 'worker']
  return <fieldset className="kb-fields">
    <legend>{ungrouped ? t.ungroupedRoles : t.roles}</legend>
    <div className="kb-row">
      {options.map(role =>
        <label key={role}><Checkbox checked={roles.includes(role)}
          onCheckedChange={on => change(on === true ? [...roles, role] : roles.filter(item => item !== role))} />
          {labels.roles[role]}</label>)}
    </div>
    <small>{t.shareHint}</small>
  </fieldset>
}
