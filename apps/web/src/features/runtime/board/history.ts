import type { Task } from '@agent-devdesk/contracts/engine/contracts.js'

function delivered(task: Task) {
  const at = Date.parse(task.result?.deliveredAt ?? '')
  return Number.isFinite(at) ? at : -Infinity
}

export function completedHistory(tasks: Task[], filtered: boolean, expanded: boolean) {
  const sorted = tasks.slice().sort((a, b) => {
    const left = delivered(a)
    const right = delivered(b)
    return left === right ? 0 : left > right ? -1 : 1
  })
  const older = filtered ? 0 : Math.max(tasks.length - 5, 0)
  return { visible: older && !expanded ? sorted.slice(0, 5) : sorted, older }
}
