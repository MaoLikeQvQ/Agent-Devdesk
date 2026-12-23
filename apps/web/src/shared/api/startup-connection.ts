export const serviceStartupMs = 25_000
export const firstSnapshotMs = 15_000

export class WorkbenchStartupError extends Error {
  constructor(readonly phase: 'connection' | 'snapshot', message: string) {
    super(message)
  }
}

// Race both non-cancellable IPC and network response/body reads against the attempt.
// Transport cancellation is best-effort; late results cannot settle the bounded promise.
export async function withinStartupBudget<T>(
  attempt: AbortSignal,
  ms: number,
  timeout: WorkbenchStartupError,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  attempt.throwIfAborted()
  const request = new AbortController()
  const cancel = () => request.abort(attempt.reason)
  attempt.addEventListener('abort', cancel, { once: true })
  const aborted = new Promise<never>((_, reject) => {
    request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
  })
  const timer = setTimeout(() => request.abort(timeout), ms)
  try {
    return await Promise.race([aborted, Promise.resolve().then(() => {
      request.signal.throwIfAborted()
      return run(request.signal)
    })])
  } finally {
    clearTimeout(timer)
    attempt.removeEventListener('abort', cancel)
  }
}
