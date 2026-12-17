// All endpoints, including SSE and downloads, go through the workbench's
// checked request function. Never put the desktop token in a URL.
export type CheckedRequest = (path: string, init?: RequestInit) => Promise<Response>

export function segment(value: string) {
  if (!value || value === '.' || value === '..') throw new TypeError('Invalid path segment')
  return encodeURIComponent(value)
}

export function query(values: Record<string, string | undefined>) {
  const params = new URLSearchParams()
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined) params.set(name, value)
  }
  return params.size ? '?' + params : ''
}

export function scope(request: CheckedRequest, root: string) {
  const raw: CheckedRequest = (path, init) => request(root + path, init)
  async function read<T>(path: string, signal?: AbortSignal): Promise<T> {
    const response = await raw(path, { signal })
    return response.json()
  }
  async function write<T>(path: string, body: unknown, method: 'POST' | 'PUT' | 'DELETE' = 'POST', signal?: AbortSignal): Promise<T> {
    const response = await raw(path, { method, body: JSON.stringify(body), signal })
    if (response.status === 204) return undefined as T
    return response.json()
  }
  return { raw, read, write }
}

export type Scope = ReturnType<typeof scope>
