import type { SessionTrace } from '@agent-devdesk/contracts/engine/trace.js'

// A tool's end updates its start slot, even when other tools finish first.
// Do not split a Markdown block on ordinary token or animation-frame boundaries.
export function replyTimeline<T extends { trace?: SessionTrace }>(calls: T[], text: string) {
  const groups: { offset: number; calls: T[] }[] = []
  for (const call of calls) {
    const previous = groups.at(-1)
    const offset = Math.max(previous?.offset ?? 0, Math.min(text.length, call.trace?.textOffset ?? 0))
    if (previous?.offset === offset) previous.calls.push(call)
    else groups.push({ offset, calls: [call] })
  }
  return groups
}
