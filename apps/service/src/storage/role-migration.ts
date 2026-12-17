import type { RoleOverride } from '@agent-devdesk/contracts'

type Previous = Omit<RoleOverride, 'id'> & { id: string }

// Keep the old verifier's settings in the original snapshot. Its permissions and
// resources must never become defaults for an implementation worker.
export function migrateActors(previous: Previous[]): RoleOverride[] {
  const migrated: RoleOverride[] = []
  for (const old of previous) {
    if (old.id === 'planner') migrated.push({ ...old, id: 'main' })
    if (old.id === 'builder') {
      migrated.push({ ...old, id: 'taskLead' })
      const worker: RoleOverride = { id: 'worker' }
      for (const field of ['modelId', 'connectionId', 'thinkingLevel', 'skillIds'] as const) {
        if (Object.hasOwn(old, field)) Object.assign(worker, { [field]: old[field] })
      }
      if (old.tools) worker.tools = old.tools.filter(tool => tool !== 'bash')
      if (Object.keys(worker).length > 1) migrated.push(worker)
    }
  }
  return migrated
}
