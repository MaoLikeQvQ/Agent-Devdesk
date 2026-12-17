import { useSyncExternalStore } from 'react'
import type { EngineEvent, EngineProject } from '../../../engine'

type Worker = { id: string; name: string }
type Output = { seq: number; workerId: string; taskId: string; text: string }
type Feed = { workers: Worker[] | null; output: Map<string, Output>; writing?: string }

function feed() {
  let current: Feed = { workers: null, output: new Map() }
  const listeners = new Set<() => void>()
  return {
    get: () => current,
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => { listeners.delete(notify) }
    },
    publish(event: EngineEvent | null) {
      if (!event) {
        current = { workers: null, output: new Map() }
      } else if (event.type === 'active-workers') {
        const { workers, outputWorkerId } = event.data
        const active = new Set(workers.map(w => w.id))
        const output = new Map([...current.output].filter(([id]) => active.has(id)))
        current = { workers, output, writing: outputWorkerId }
      } else if (event.type === 'worker-output') {
        const { workerId, seq, text } = event.data
        const line = text.trim().split(/\r?\n/).at(-1)?.trim()
        if (!line || !current.workers?.some(worker => worker.id === workerId)) return
        if ((current.output.get(workerId)?.seq ?? -1) >= seq) return
        const output = new Map(current.output)
        output.set(workerId, { ...event.data, text: line.slice(0, 400) })
        current = { ...current, output, writing: workerId }
      } else return
      listeners.forEach(notify => notify())
    },
  }
}

// Retain only transient public events from the current project subscription.
const feeds = new WeakMap<EngineProject, ReturnType<typeof feed>>()
function projectFeed(project: EngineProject) {
  const existing = feeds.get(project)
  if (existing) return existing
  const value = feed()
  feeds.set(project, value)
  return value
}

export function publishBoardEvent(project: EngineProject, event: EngineEvent | null) {
  projectFeed(project).publish(event)
}

export function useBoardFeed(project: EngineProject) {
  const stream = projectFeed(project)
  return useSyncExternalStore(stream.subscribe, stream.get)
}

export function latestByTask(output: Map<string, Output>) {
  const latest = new Map<string, Output>()
  for (const item of output.values()) {
    if ((latest.get(item.taskId)?.seq ?? -1) < item.seq) latest.set(item.taskId, item)
  }
  return latest
}
