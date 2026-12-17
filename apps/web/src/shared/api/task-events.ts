import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import type { MainDetail } from './types'
import { subscribe } from './client'

export function useTaskEvents(connected: boolean) {
  const client = useQueryClient()
  const cursor = useRef(0)
  useEffect(() => {
    if (!connected) return
    const abort = new AbortController()
    let retry: ReturnType<typeof setTimeout> | undefined
    let refresh: ReturnType<typeof setTimeout> | undefined
    const pending = new Set<string>()
    function connect() {
      void subscribe(abort.signal, cursor.current, (event) => {
        if (event) {
          if (event.seq <= cursor.current) return
          cursor.current = event.seq
          pending.add(event.taskId)
          if (event.kind === 'task.status_changed' || event.kind === 'task.created' || event.kind.startsWith('question.')) {
            void client.invalidateQueries({ queryKey: ['discussion'] })
          }
        }
        if (refresh !== undefined) return
        refresh = setTimeout(() => {
          refresh = undefined
          void client.invalidateQueries({ queryKey: ['snapshot'] })
          if (!pending.size) void client.invalidateQueries({ queryKey: ['task'] })
          for (const id of pending) {
            void client.invalidateQueries({ queryKey: ['task', id] })
            void client.invalidateQueries({ queryKey: ['files', id] })
            void client.invalidateQueries({ queryKey: ['diff', id] })
          }
          pending.clear()
        }, 220)
      }, event => {
        const key = ['discussion', event.sessionId]
        if (event.done) {
          void client.invalidateQueries({ queryKey: key })
          return
        }
        client.setQueryData<MainDetail>(key, current => {
          const activity = current?.activity
          if (!current || !activity || activity.startedAt !== event.startedAt || (activity.stream?.length ?? 0) !== event.offset) return current
          return { ...current, activity: { ...activity, stream: (activity.stream ?? '') + (event.delta ?? '') } }
        })
      }).catch(() => {}).finally(() => {
        if (!abort.signal.aborted) retry = setTimeout(connect, 3500)
      })
    }

    connect()
    return () => {
      abort.abort()
      clearTimeout(retry)
      clearTimeout(refresh)
    }
  }, [client, connected])
}

