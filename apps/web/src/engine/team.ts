import type { TaskTeamSummary, TeamMemberSummary } from '@agent-devdesk/contracts/engine/worker-observability.js'
import type { TaskEvent } from '@agent-devdesk/contracts/engine/contracts.js'
import type { EngineEvent } from './events'

type Watcher = {
  notify: (team: TaskTeamSummary) => void
  refresh: () => void
}

// Each execution has one terminal state. HTTP responses may arrive behind SSE.
export function teamUpdates() {
  const watchers = new Map<string, Set<Watcher>>()
  // Only the public live channel carries displayable output. Never derive it
  // from replayed tool events or match a previous execution by display name.
  const latest = new Map<string, { taskId: string; seq: number; text: string }>()
  function activity(event: Extract<EngineEvent, { type: 'active-workers' | 'worker-output' }>) {
    if (event.type === 'active-workers') {
      const active = new Set(event.data.workers.map(worker => worker.id))
      for (const id of latest.keys()) if (!active.has(id)) latest.delete(id)
      return
    }
    const { taskId, workerId, seq, text } = event.data
    const line = text.trim().split(/\r?\n/).at(-1)?.trim()
    if (!line || seq <= (latest.get(workerId)?.seq ?? -1)) return
    latest.set(workerId, { taskId, seq, text: line.slice(0, 12000) })
  }
  function output(taskId: string, workerId: string) {
    const item = latest.get(workerId)
    return item?.taskId === taskId ? item.text : undefined
  }
  const snapshots = new Map<string, TaskTeamSummary>()
  const updates = new Map<string, Map<string, { seq: number; member: TeamMemberSummary }>>()
  function merge(incoming: TaskTeamSummary): TaskTeamSummary {
    const { taskId } = incoming
    const previous = snapshots.get(taskId)
    const base = previous && previous.seq > incoming.seq ? previous : incoming
    const patches = updates.get(taskId)
    const members = base.members.map(member => {
      const last = previous?.members.find(prior => prior.id === member.id)
      if (last && last.status !== 'running' && member.status === 'running') return last
      const patch = patches?.get(member.id)
      if (!patch || patch.seq <= base.seq) return member
      return member.status !== 'running' && patch.member.status === 'running' ? member : patch.member
    })
    if (patches) for (const [id, patch] of patches) if (patch.seq <= base.seq) patches.delete(id)
    if (!patches?.size) updates.delete(taskId)
    const result = { ...base, members }
    snapshots.set(taskId, result)
    for (const watcher of watchers.get(taskId) ?? []) watcher.notify(result)
    return result
  }
  function receive(event: TaskEvent) {
    const id = event.taskId
    const member = event.data.teamMember as TeamMemberSummary | undefined
    if (!id) return
    const data = event.data
    if (data.teamChanged || data.monitorChanged || data.execution || data.workItemId || data.workItemStatus) {
      for (const watcher of watchers.get(id) ?? []) watcher.refresh()
    }
    if (!member?.id) return
    const snapshot = snapshots.get(id)
    if (snapshot && event.seq <= snapshot.seq) return
    if (member.status === 'running' && snapshot?.members.some(item => item.id === member.id && item.status !== 'running')) return
    const patches = updates.get(id) ?? new Map()
    const previous = patches.get(member.id)
    if (previous && (previous.seq >= event.seq || (previous.member.status !== 'running' && member.status === 'running'))) return
    patches.set(member.id, { seq: event.seq, member })
    // Unopened tasks also emit patches. Their next full snapshot is authoritative.
    if (patches.size > 512) patches.delete(patches.keys().next().value!)
    updates.set(id, patches)
    if (updates.size > 128) updates.delete(updates.keys().next().value!)
    return snapshot && merge(snapshot)
  }
  // Refresh only visible teams. A burst of Worker events needs one snapshot,
  // plus one follow-up if an event arrived during the HTTP read.
  function watch(id: string, load: (signal: AbortSignal) => Promise<TaskTeamSummary>,
    notify: Watcher['notify'], onError: (error: unknown) => void) {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let pending = false
    let dirty = false
    const refresh = () => {
      if (pending) { dirty = true; return }
      timer ??= setTimeout(fetchTeam, 200)
    }
    async function fetchTeam() {
      timer = undefined
      pending = true
      try {
        const next = await load(controller.signal)
        if (!controller.signal.aborted) merge(next)
      } catch (error) {
        if (!controller.signal.aborted) onError(error)
      } finally {
        pending = false
        if (dirty && !controller.signal.aborted) {
          dirty = false
          refresh()
        }
      }
    }
    const group = watchers.get(id) ?? new Set<Watcher>()
    const watcher = { notify, refresh }
    watchers.set(id, group)
    group.add(watcher)
    void fetchTeam()
    return () => {
      controller.abort()
      clearTimeout(timer)
      group.delete(watcher)
      if (!group.size && watchers.get(id) === group) watchers.delete(id)
    }
  }
  return { merge, receive, watch, activity, output, current: (id: string) => snapshots.get(id) }
}
