import { useCallback, useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { Snapshot } from '@agent-devdesk/contracts/engine/contracts.js'
import type { EngineProject } from '../../engine'
import { api } from '../../shared/api/client'
import { publishBoardEvent } from './board/live'
import { publishChatEvent } from './chat'

export function useRuntime(project: EngineProject) {
  const client = useQueryClient()
  const [offline, setOffline] = useState(false)
  const [expired, setExpired] = useState(false)
  const snapshot = useQuery({
    queryKey: ['runtime', project.runtimeId],
    queryFn: ({ signal }) => project.snapshot(signal),
    refetchInterval: offline ? 3000 : 30000,
    enabled: !expired,
  })
  const ready = !!snapshot.data
  const refresh = useCallback(() => {
    void client.invalidateQueries({ queryKey: ['runtime', project.runtimeId] })
  }, [client, project])
  useEffect(() => {
    if (!ready) return
    const controller = new AbortController()
    const { signal } = controller
    let cursor = client.getQueryData<Snapshot>(['runtime', project.runtimeId])!.lastSeq
    let retry: number | undefined
    let update: number | undefined
    async function connect() {
      try {
        const status = await api.engine.status(project.id, signal)
        if (signal.aborted) return
        if (status.runtimeId !== project.runtimeId) {
          setExpired(true)
          return
        }
        publishBoardEvent(project, null)
        setOffline(false)
        refresh()
        await project.subscribe(signal, cursor, event => {
          publishChatEvent(project, event)
          publishBoardEvent(project, event)
          if (event.type !== 'change') return
          cursor = event.data.seq
          if (update === undefined) update = window.setTimeout(() => {
            update = undefined
            refresh()
          }, 180)
        })
      } catch {
        // A stopped runtime and a transport interruption both close the stream.
        // Check the runtime identity before accepting any more events.
      }
      if (signal.aborted) return
      publishBoardEvent(project, null)
      setOffline(true)
      retry = window.setTimeout(connect, 1800)
    }
    void connect()
    return () => {
      controller.abort()
      publishBoardEvent(project, null)
      window.clearTimeout(retry)
      window.clearTimeout(update)
    }
  }, [client, project, ready, refresh])
  return { snapshot, refresh, offline, expired }
}
