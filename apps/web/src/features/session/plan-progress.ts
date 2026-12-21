import type { BoardTask, MainDetail } from '../../shared/api/types'

// Messages retain their task IDs after deletion. Only the current project's live
// snapshot can turn an old notice back into a progress card on restore.
export function planProgressByMessage(detail: Pick<MainDetail, 'session' | 'messages'>, tasks: BoardTask[]): Map<string, BoardTask[]> {
  const cards = new Map<string, BoardTask[]>()
  const { session } = detail
  if (session.target !== 'main' || !session.projectId) return cards

  const linked = new Map(tasks
    .filter(task => task.projectId === session.projectId && task.originMainSessionId === session.id)
    .map(task => [task.id, task]))
  const plans = new Map<string, BoardTask[]>()
  for (const message of detail.messages) {
    if (message.sessionId !== session.id || !message.taskId) continue
    const task = linked.get(message.taskId)
    if (!task) continue
    linked.delete(task.id)

    // The first linked notice anchors each group. Polling may change the order
    // of board tasks, but never the order in which the plan was created.
    const members = task.plan && plans.get(task.plan.id)
    if (members) members.push(task)
    else {
      const group = [task]
      if (task.plan) plans.set(task.plan.id, group)
      cards.set(message.id, group)
    }
  }
  return cards
}

type Message = MainDetail['messages'][number]
type ConversationRow = {
  message: Message
  group?: BoardTask[]
  notices?: Message[]
}

// Only fold consecutive status notices into their own plan. A new discussion,
// a question with details, or another plan always keeps its place in the chat.
export function conversationRows(detail: Pick<MainDetail, 'session' | 'messages'>, tasks: BoardTask[]) {
  const cards = planProgressByMessage(detail, tasks)
  const rows: ConversationRow[] = []
  for (const message of detail.messages) {
    const group = cards.get(message.id)
    const notice = message.role === 'system' && message.sessionId === detail.session.id &&
      !!message.taskId && !message.activity && !message.attachments?.length && !message.text.includes('\n')
    const previous = rows.at(-1)
    if (notice && previous?.notices && previous.group?.some(task => task.id === message.taskId)) {
      previous.notices.push(message)
    } else {
      rows.push({ message, group, notices: group && notice ? [message] : undefined })
    }
  }
  return rows
}
