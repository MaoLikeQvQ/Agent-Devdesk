import type { Role } from '@agent-devdesk/contracts/engine/contracts.js'
import type { KnowledgeHit, KnowledgeStatus } from '@agent-devdesk/contracts/engine/knowledge.js'
import { Checkbox } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import * as React from 'react'
import type { EngineProject } from '../../../engine'
import type { WorkspaceView } from '../views/navigation'
import { isExpired } from './lifecycle'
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
      await client.invalidateQueries({ queryKey: ['resources', 'unified'] })
      done?.()
    },
  })
}

export function Description({ item }: { item: KnowledgeHit }): React.ReactElement {
  const { source, status, outcome, version } = item
  return <small>
    {source.kind === 'memory' ? t.sources.memory : source.label || t.sources[source.kind]} · {t.version} {version}
    {item.module && ' · ' + t.module + ' ' + item.module}
    {item.applicableVersion && ' · ' + t.applicableVersion + ' ' + item.applicableVersion}
    {outcome && ' · ' + t.outcomes[outcome]}
    {status !== 'active' && <span className="kb-warning"> · {status === 'pending' && isExpired(item) ? t.expired : t.statuses[status]}</span>}
  </small>
}

export function Roles({ roles, change, ungrouped }: { roles: Role[]; change: (roles: Role[]) => void; ungrouped?: boolean }) {
  const options: Role[] = ungrouped ? ['main'] : ['main', 'taskLead', 'worker']
  return <details>
    <summary>{t.permissions} · {roles.length ? t.permitted : t.private}</summary>
    <div className="kb-row">
      {options.map(role =>
        <label key={role}><Checkbox checked={roles.includes(role)}
          onCheckedChange={on => change(on === true ? [...roles, role] : roles.filter(item => item !== role))} />
          {ungrouped ? t.ungroupedRoles : t.uses[role]}</label>)}
    </div>
    <small>{t.shareHint}</small>
  </details>
}
