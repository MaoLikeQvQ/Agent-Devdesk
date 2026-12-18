import type { Role, Snapshot } from '@agent-devdesk/contracts/engine/contracts.js'
import type { KnowledgeStatus } from '@agent-devdesk/contracts/engine/knowledge.js'
import { Checkbox } from '@radix-ui/themes'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { EngineProject } from '../../../engine'
import type { WorkspaceView } from '../views/navigation'
import { t as labels } from '../settings/zh-CN'
import { t } from './zh-CN'

export type ProjectView = { project: EngineProject; snapshot: Snapshot; go: (view: WorkspaceView) => void }
export type Panel = { project: EngineProject; status: KnowledgeStatus }
export const libraryKey = (project: EngineProject) => ['runtime-knowledge', project.id, project.runtimeId]

export function useUpdate<T>(project: EngineProject, mutate: (input: T) => Promise<KnowledgeStatus>, done?: () => void) {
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

export function Roles({ roles, change }: { roles: Role[]; change: (roles: Role[]) => void }) {
  return <fieldset className="kb-fields">
    <legend>{t.roles}</legend>
    <div className="kb-row">
      {(['main', 'taskLead', 'worker'] as const).map(role =>
        <label key={role}><Checkbox checked={roles.includes(role)}
          onCheckedChange={on => change(on === true ? [...roles, role] : roles.filter(item => item !== role))} />
          {labels.roles[role]}</label>)}
    </div>
    <small>{t.shareHint}</small>
  </fieldset>
}
