import { z } from 'zod'
import type { ModelProtocol } from '@agent-devdesk/contracts'
import type { LocalResource } from './catalog.js'

export const inferenceSchema = z.strictObject({
  resourceId: z.string().min(1).max(160),
  protocol: z.enum(['openai-completions', 'openai-responses', 'anthropic-messages']),
  payload: z.record(z.string(), z.unknown()),
})

const paths: Record<ModelProtocol, string> = {
  'openai-completions': '/chat/completions',
  'openai-responses': '/responses',
  'anthropic-messages': '/v1/messages',
}

// Only pass inference parameters used by the SDK. Omit provider-side sessions,
// credentials, upstream overrides and tools hosted under the provider's account.
const parameters = new Set([
  'model',
  'stream',
  'stream_options',
  'messages',
  'input',
  'instructions',
  'system',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'temperature',
  'top_p',
  'top_k',
  'seed',
  'stop',
  'stop_sequences',
  'max_tokens',
  'max_output_tokens',
  'max_completion_tokens',
  'thinking',
  'reasoning',
  'reasoning_effort',
  'output_config',
  'frequency_penalty',
  'presence_penalty',
  'response_format',
  'text',
  'verbosity',
  'include',
  'store',
  'metadata',
  'prompt_cache_key',
  'prompt_cache_retention',
  'cache_control',
  'service_tier',
  'truncation',
  'user',
  'safety_identifier',
  'logprobs',
  'top_logprobs',
  'min_p',
  'repetition_penalty',
  'enable_thinking',
  'chat_template_kwargs',
])
function portableContent(value: unknown, depth = 0): boolean {
  if (depth > 64) return false
  if (!value || typeof value !== 'object') return true
  if (Array.isArray(value)) return value.every((entry) => portableContent(entry, depth + 1))
  return Object.entries(value).every(([key, entry]) => {
    if (
      [
        'file_id',
        'file_url',
        'remote_image_url',
        'server_url',
        'container_id',
        'api_key',
        'authorization',
        'base_url',
      ].includes(key)
    )
      return false
    if (
      key === 'type' &&
      [
        'item_reference',
        'computer_call_output',
        'mcp_call',
        'mcp_approval_response',
        'server_tool_use',
      ].includes(String(entry))
    )
      return false
    if ((key === 'url' || key === 'image_url') && typeof entry === 'string')
      return /^data:image\/[a-z0-9.+-]+;base64,/i.test(entry)
    return portableContent(entry, depth + 1)
  })
}

export function portable(payload: Record<string, unknown>, protocol: ModelProtocol) {
  if (
    payload.stream !== true ||
    payload.store === true ||
    Object.keys(payload).some((key) => !parameters.has(key))
  )
    return false
  const responses = protocol === 'openai-responses'
  if (
    !Array.isArray(responses ? payload.input : payload.messages) ||
    (responses ? payload.messages : payload.input) !== undefined
  )
    return false
  if (
    payload.tools !== undefined &&
    (!Array.isArray(payload.tools) ||
      payload.tools.some(
        (tool) =>
          !tool ||
          typeof tool !== 'object' ||
          (protocol === 'anthropic-messages'
            ? tool.type !== undefined && tool.type !== 'custom'
            : tool.type !== 'function'),
      ))
  )
    return false
  return portableContent(payload.input ?? payload.messages) && portableContent(payload.system)
}

export function upstream(model: LocalResource, payload: Record<string, unknown>, signal: AbortSignal) {
  const url = new URL(model.baseUrl)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw new Error('无效模型地址')
  const suffix = paths[model.protocol]
  const base = url.pathname.replace(/\/+$/, '')
  url.pathname =
    base + (model.protocol === 'anthropic-messages' && base.endsWith('/v1') ? '/messages' : suffix)
  const headers = new Headers({ 'content-type': 'application/json', accept: 'text/event-stream' })
  if (model.protocol === 'anthropic-messages') {
    headers.set('anthropic-version', '2023-06-01')
    headers.set('x-api-key', model.apiKey)
  } else if (model.apiKey) headers.set('authorization', 'Bearer ' + model.apiKey)
  const body = { ...payload, model: model.modelId, stream: true }
  if (model.protocol === 'openai-responses') Object.assign(body, { store: false })
  return fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'error' })
}

export function failure(status: number, retryAfter?: string | null) {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (retryAfter && retryAfter.length < 90) headers.set('retry-after', retryAfter)
  return new Response(JSON.stringify({ error: { message: '共享推理请求不可用（' + status + '）' } }), {
    status,
    headers,
  })
}

/** Hold capacity through the last byte. Never replay a stream after headers. */
export function watch(
  response: Response,
  signal: AbortSignal,
  finish: (status: number) => void,
  protocol?: ModelProtocol,
) {
  if (!response.body) {
    finish(response.status)
    return response
  }
  const reader = response.body.getReader()
  let done = false
  const decoder = new TextDecoder()
  let partial = ''
  let complete = false
  // SDKs may cancel the reader as soon as the last SSE record arrives.
  function observe(chunk: Uint8Array) {
    if (!protocol || complete) return
    const lines = (partial + decoder.decode(chunk, { stream: true })).split(/\r?\n/)
    partial = lines.pop()!.slice(-1024 * 1024)
    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      const text = line.slice(5).trim()
      if (protocol === 'openai-completions') complete = text === '[DONE]'
      else if (text.includes(protocol === 'openai-responses' ? 'response.completed' : 'message_stop')) {
        try {
          complete =
            JSON.parse(text)?.type ===
            (protocol === 'openai-responses' ? 'response.completed' : 'message_stop')
        } catch {}
      }
      if (complete) break
    }
  }
  function settle(code: number) {
    if (done) return
    done = true
    signal.removeEventListener('abort', abort)
    finish(code)
  }
  function abort() {
    settle(signal.reason?.name === 'TimeoutError' ? 504 : 499)
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read()
        signal.throwIfAborted()
        if (next.done) {
          if (protocol && !complete) throw new Error('共享推理流在完成前中断')
          settle(response.status)
          controller.close()
        } else {
          observe(next.value)
          controller.enqueue(next.value)
        }
      } catch (error) {
        settle(502)
        controller.error(error)
      }
    },
    cancel(reason) {
      settle(complete ? response.status : 499)
      return reader.cancel(reason)
    },
  })
  const headers = new Headers(response.headers)
  headers.delete('content-encoding')
  headers.delete('content-length')
  return new Response(body, { status: response.status, headers })
}
