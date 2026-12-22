import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import type { Role } from '@agent-devdesk/contracts/engine/contracts.js'
import type { EngineProject } from '../../../engine'
import { Choice, ErrorBox, Loading } from '../../../shared/ui/ui'
import { t } from './zh-CN'

export type Props = { project: EngineProject; refresh: () => void }
export function RoleChoice({ role, set }: { role: Role; set: (role: Role) => void }) {
  return <Choice label={t.role} options={Object.entries(t.roles)} value={role} onChange={id => set(id as Role)} />
}

export function Read<T>({ project, name, load, children }: {
  project: { id: string; runtimeId?: string }
  name: string[]
  load: (signal: AbortSignal) => Promise<T>
  children: (data: T) => ReactNode
}) {
  const result = useQuery({
    queryKey: ['runtime-settings', project.id, project.runtimeId, ...name],
    queryFn: ({ signal }) => load(signal),
    retry: false,
  })
  if (result.isPending) return <Loading />
  if (result.isError) return <ErrorBox error={result.error} retry={() => void result.refetch()} />
  return children(result.data)
}

export type Run = (action: () => Promise<unknown>, success?: () => void, notice?: string) => void

export function Actions({ refresh, children }: {
  refresh: () => void
  children: (run: Run) => ReactNode
}) {
  const client = useQueryClient()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<unknown>()
  const [message, setMessage] = useState('')
  const run: Run = async (action, success, notice) => {
    if (pending) return
    setPending(true)
    setError(null)
    setMessage('')
    try {
      const result = await action()
      success?.()
      if (result && typeof result === 'object' && 'success' in result && 'message' in result) {
        setMessage(String(result.message))
      } else {
        await client.invalidateQueries({ queryKey: ['runtime-settings'] })
        refresh()
        setMessage(notice ?? t.done)
      }
    } catch (cause) {
      setError(cause)
    } finally {
      setPending(false)
    }
  }
  return <fieldset disabled={pending} className="runtime-fields" onChange={() => setMessage('')}>
    {children(run)}
    <ErrorBox error={error} />
    <small role="status">{pending ? t.pending : message}</small>
  </fieldset>
}
