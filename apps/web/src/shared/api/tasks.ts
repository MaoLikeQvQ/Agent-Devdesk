import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from './client'
import { activeStatuses, type TaskAction } from './types'

export function useTask(id: string) {
  return useQuery({
    queryKey: ['task', id],
    queryFn: ({ signal }) => api.task(id, signal),
    refetchInterval: (query) => query.state.data?.rechecking || activeStatuses.includes(query.state.data?.task.status ?? 'draft') ? 1800 : 5000,
  })
}

export function useTaskAction(id: string, onSuccess?: (action: TaskAction) => void) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (input: Parameters<typeof api.action>[1]) => api.action(id, input),
    onSuccess: async (_, { name }) => {
      onSuccess?.(name)
      await Promise.all([
        client.invalidateQueries({ queryKey: ['task', id] }),
        client.invalidateQueries({ queryKey: ['snapshot'] }),
      ])
    },
  })
}
