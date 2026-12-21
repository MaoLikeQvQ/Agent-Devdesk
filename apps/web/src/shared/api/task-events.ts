import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import type { MainLive } from '@agent-devdesk/contracts'
import type { MainDetail } from './types'
import { subscribe } from './client'
import { applyMainDeltas } from './main-stream'

export function useTaskEvents(connected: boolean) {
  const client = useQueryClient()
  const cursor = useRef(0)
  useEffect(() => {
    if (!connected) return
    const abort = new AbortController()
    let retry: ReturnType<typeof setTimeout> | undefined
    let refresh: ReturnType<typeof setTimeout> | undefined
    const pending = new Set<string>()
    let trashChanged = false
    const streams = new Map<string, MainLive[]>()
    let streamTimer: ReturnType<typeof setTimeout> | undefined
    function flushStreams() {
      clearTimeout(streamTimer)
      streamTimer = undefined
      for (const [id, events] of streams) {
        client.setQueryData<MainDetail>(['discussion', id], current => applyMainDeltas(current, events))
      }
      streams.clear()
    }

    function connect() {
      void subscribe(abort.signal, cursor.current, (event) => {
        if (event) {
          if (event.seq <= cursor.current) return
          cursor.current = event.seq
          if (event.kind === 'task.trashed' || event.kind === 'task.purged') {
            // 快照刷新前，旧窗口可能还在显示该任务，避免再次请求已移走的详情。
            trashChanged = true
            pending.delete(event.taskId)
            client.removeQueries({ queryKey: ['task', event.taskId] })
          } else {
            if (event.kind === 'task.restored') trashChanged = true
            pending.add(event.taskId)
          }
          if (event.kind === 'task.status_changed' || event.kind === 'task.created' || event.kind.startsWith('question.')) {
            void client.invalidateQueries({ queryKey: ['discussion'] })
          }
        }
        if (refresh !== undefined) return
        refresh = setTimeout(() => {
          refresh = undefined
          void client.invalidateQueries({ queryKey: ['snapshot'] })
          if (trashChanged || !pending.size) void client.invalidateQueries({ queryKey: ['task-trash'] })
          if (!trashChanged && !pending.size) void client.invalidateQueries({ queryKey: ['task'] })
          trashChanged = false
          for (const id of pending) {
            void client.invalidateQueries({ queryKey: ['task', id] })
            void client.invalidateQueries({ queryKey: ['files', id] })
            void client.invalidateQueries({ queryKey: ['diff', id] })
          }
          pending.clear()
        }, 220)
      }, event => {
        if (abort.signal.aborted) return
        if (event.done) {
          flushStreams()
          void client.invalidateQueries({ queryKey: ['snapshot'] })
          void client.invalidateQueries({ queryKey: ['discussion', event.sessionId] })
          return
        }
        const batch = streams.get(event.sessionId)
        if (batch) batch.push(event)
        else streams.set(event.sessionId, [event])
        streamTimer ??= setTimeout(flushStreams, 32)
      }).catch(() => {}).finally(() => {
        if (!abort.signal.aborted) retry = setTimeout(connect, 3500)
      })
    }

    connect()
    return () => {
      abort.abort()
      clearTimeout(retry)
      clearTimeout(refresh)
      clearTimeout(streamTimer)
    }
  }, [client, connected])
}

