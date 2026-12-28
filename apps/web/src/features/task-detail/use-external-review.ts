import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ExternalReviewInput, Task } from '@agent-devdesk/contracts'
import { useState } from 'react'
import { api } from '../../shared/api/client'
import type { Detail } from '../../shared/api/types'
import { canInspectReview, reviewActions, reviewInput, reviewMatches, sameReview } from './external-review'

export function useExternalReview(id: string, detail: Detail | undefined, openChecks: () => void) {
  const client = useQueryClient()
  const task = detail?.task
  const enabled = !!detail && canInspectReview(detail)
  const [confirmation, setConfirmation] = useState<{ task: Task; input: ExternalReviewInput; headSha?: string }>()
  // Reading the working tree can be costly. Don't repeat it on the task's polling interval.
  const inspection = useQuery({
    queryKey: ['external-review', id, task?.revision, task?.goalVersion, task?.updatedAt],
    queryFn: ({ signal }) => api.externalReview(id, signal),
    enabled, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
  })
  const review = enabled && task && inspection.isSuccess && reviewMatches(task, inspection.data) ? inspection.data : undefined
  const input = task && !inspection.isFetching ? reviewInput(task, review) : undefined
  const mutation = useMutation({
    mutationFn: (payload: ExternalReviewInput) => api.startExternalReview(id, payload),
    onSuccess: () => {
      setConfirmation(undefined)
      openChecks()
    },
    onSettled: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['task', id] }),
        client.invalidateQueries({ queryKey: ['snapshot'] }),
      ])
    },
  })
  const valid = confirmation && task && confirmation.headSha === review?.headSha && sameReview(task, confirmation.task, confirmation.input, input)
  const { advanced, allowResume } = reviewActions(review)
  return {
    advanced, canResume: !enabled || (!inspection.isFetching && allowResume),
    enabled, review, input, confirmation, valid, mutation,
    loading: inspection.isFetching,
    error: enabled && inspection.error,
    refresh: () => void inspection.refetch(),
    open: () => {
      if (!input || !task || mutation.isPending) return
      mutation.reset()
      setConfirmation({ task, input, headSha: review?.headSha })
    },
    close: () => {
      if (mutation.isPending) return
      setConfirmation(undefined)
      if (mutation.isError && enabled) void inspection.refetch()
    },
    submit: () => {
      if (valid && !mutation.isPending && !mutation.isError) mutation.mutate(confirmation.input)
    },
  }
}
