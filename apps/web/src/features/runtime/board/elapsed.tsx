import { useSyncExternalStore } from 'react'
import type { TaskElapsed } from '@agent-devdesk/contracts/engine/contracts.js'
import { elapsedClock, isTaskElapsedRunning, readTaskElapsed, type EngineProject } from '../../../engine'
import { boardText as text } from './zh-CN'

const frozen = () => () => {}
export function TaskTime({ project, elapsed }: { project: EngineProject; elapsed?: TaskElapsed }) {
  const clock = project.clock
  const now = useSyncExternalStore(isTaskElapsedRunning(elapsed) ? clock.subscribe : frozen, clock.getNow)
  const value = readTaskElapsed(elapsed, now)
  return <span title={text.elapsed} className="runtime-task-time">
    {value.milliseconds !== null ? elapsedClock(value.milliseconds) :
      value.state === 'not-started' ? text.notStarted : text.missing}
  </span>
}
