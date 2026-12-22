import { randomUUID } from 'node:crypto'
import type { AgentSession, ContextEvent, ExtensionFactory } from '@earendil-works/pi-coding-agent'
import { estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate'
import type { MemoryEntry, ResourceUse } from '@agent-devdesk/contracts'
import type { MemorySelection } from '@agent-devdesk/contracts/engine/memory.js'
import type { Store } from '../storage/store.js'
import { now } from '../domain/domain.js'
import { renderMemory } from '../engine/memory.js'
import { workspaceMemoryEntry } from './workspace-proposal.js'
import { z } from 'zod'

type Origin = Pick<ResourceUse, 'projectId' | 'target' | 'runId' | 'sessionId' | 'taskId'>
type Summary = Omit<MemoryEntry, 'content'>
type Selection = { preferences: MemoryEntry[]; index: Summary[]; omitted: boolean; text: string }
type Request = { selection?: Selection; marker: string }
const start = '<available_memory>\n'
const end = '</available_memory>'
const more = 'More entries available via search_memory.\n'

function line(entry: Summary | MemoryEntry) {
  const { id, target, projectId, category, title, version } = entry
  const content = 'content' in entry ? entry.content : undefined
  const value = { id, role: target, scope: projectId ? 'project' : 'global', type: category, title, version, content }
  return JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e') + '\n'
}

export function selectMemory(entries: MemoryEntry[]): Selection {
  const preferences: MemoryEntry[] = []
  const index: Summary[] = []
  let full = '', titles = '', omitted = false
  for (const entry of entries) {
    if (entry.category === 'preference') {
      const next = full + line(entry)
      if (estimateTextTokens(next) <= 3000) {
        preferences.push(entry)
        full = next
        continue
      }
    }
    const { content: _, ...summary } = entry
    const next = titles + line(summary)
    if (estimateTextTokens(start + next + more + end) <= 1000) {
      index.push(summary)
      titles = next
    } else omitted = true
  }
  const text = full || titles || omitted ? start + full + titles + (omitted ? more : '') + end : ''
  return { preferences, index, omitted, text }
}

const readResult = z.object({
  id: z.union([z.string().uuid(), z.string().max(160).regex(/^(?:M|K[SD]?)-[a-zA-Z0-9-]+$/)]),
  title: z.string(), content: z.string(), version: z.number().int().positive(),
  type: z.enum(['fact', 'decision', 'procedure', 'preference']), scope: z.enum(['project', 'global']),
  role: z.enum(['main', 'worker', 'taskLead']), createdAt: z.string().optional(), updatedAt: z.string().optional(),
})

function workspaceSelection(projectId: string, selected: MemorySelection): Selection {
  return {
    preferences: [...selected.preferences, ...selected.knowledge ?? []].map(entry => workspaceMemoryEntry(projectId, entry)),
    index: selected.index.map(({ id, title, version, createdAt, updatedAt, scope, type, role }) => ({
      id, title, version, createdAt, updatedAt, enabled: true, category: type, target: role,
      projectId: scope === 'project' ? projectId : null,
    })),
    omitted: selected.omitted, text: renderMemory(selected),
  }
}

export function ungroupedMemoryContext(store: Store, sessionId: string, text: string) {
  if (!store.workspaceMemory?.(null)?.knowledge?.recall) return
  return new MemoryContext(store, { projectId: 'ungrouped', target: 'main', runId: randomUUID(), sessionId }, () =>
    store.workspaceMemory?.(null)?.selectForRequest('main', text, undefined, {
      projectMemory: true, globalMemory: false, knowledgeOnly: true, legacy: [],
    }) ?? [])
}

export class MemoryContext {
  private pending = new WeakMap<AbortSignal, Request>()
  private previous?: { signature: string; ids: string[] }
  constructor(private store: Store, private origin: Origin, private entries: () => MemoryEntry[] | MemorySelection) {}

  prepare(event: ContextEvent, signal?: AbortSignal) {
    if (!signal || signal.aborted) return
    let selection: Selection
    try {
      const entries = this.entries()
      selection = Array.isArray(entries) ? selectMemory(entries) : workspaceSelection(this.origin.projectId, entries)
    } catch {
      this.pending.set(signal, { marker: '' })
      return
    }
    const marker = selection.text ? '<!--devdesk-memory:' + randomUUID() + '-->' : ''
    this.pending.set(signal, { selection, marker })
    if (!selection.text) return
    const messages = [...event.messages]
    const index = Math.max(0, messages.findLastIndex(message => message.role === 'user'))
    messages.splice(index, 0, {
      role: 'custom', customType: 'devdesk-memory', display: false,
      content: [{ type: 'text', text: selection.text + marker }], timestamp: messages[index]?.timestamp ?? Date.now(),
    })
    return { messages }
  }

  observe(signal: AbortSignal) {
    const request = this.pending.get(signal)
    this.pending.delete(signal)
    if (!request) return
    const { selection, marker } = request
    let present = false, recorded = false
    return {
      prepare(payload: unknown) {
        present = false
        if (!marker || !selection) return payload
        return cleanPayload(payload, marker, selection.text, () => { present = true })
      },
      confirm: () => {
        if (recorded) return
        recorded = true
        const status = !selection ? 'failed' : !selection.text ? 'empty' : present ? 'loaded' : 'unconfirmed'
        try {
          this.record(status, present ? selection : undefined)
        } catch {
          console.warn('记忆发送记录未能保存')
        }
      },
    }
  }

  private insert(id: string, item: ResourceUse) {
    const key = this.origin.projectId + '/' + this.origin.target
    this.store.db.prepare('INSERT OR IGNORE INTO records VALUES (?,?,?,?)').run('resourceUse', id, key, JSON.stringify(item))
  }

  private record(status: ResourceUse['collection'], selection?: Selection) {
    const signature = status + (selection?.text ?? '')
    const stamp = now()
    const prior = this.previous
    if (prior?.signature === signature) {
      const update = this.store.db.prepare("UPDATE records SET body=json_set(body,'$.lastAt',?) WHERE kind='resourceUse' AND id=?")
      this.store.db.transaction(() => prior.ids.forEach(id => update.run(stamp, id)))()
      return
    }
    const ids: string[] = []
    const base = { ...this.origin, createdAt: stamp, lastAt: stamp }
    const save = (item: ResourceUse) => {
      const id = randomUUID()
      this.insert(id, item)
      ids.push(id)
    }
    this.store.db.transaction(() => {
      save({ ...base, source: 'memoryCollection', resourceId: this.origin.runId, name: '', collection: status, omitted: selection?.omitted })
      for (const entry of selection?.preferences ?? []) {
        save({ ...base, source: 'memory', resourceId: entry.id, name: entry.title, version: entry.version, memory: entry })
      }
      for (const entry of selection?.index ?? []) {
        save({ ...base, source: 'memoryIndex', resourceId: entry.id, name: entry.title, version: entry.version, summary: entry })
      }
    })()
    this.previous = { signature, ids }
  }

  read(messageId: string, callId: string, details: unknown) {
    const parsed = readResult.safeParse(details)
    if (!parsed.success) return
    const { role, scope, type, ...entry } = parsed.data
    if (this.origin.target !== 'main' && this.origin.target !== role) return
    const memory = { ...entry, target: role, category: type, enabled: true, projectId: scope === 'project' ? this.origin.projectId : null }
    this.insert(this.origin.runId + '/' + messageId, {
      ...this.origin, source: 'read', memory, callId, messageId, createdAt: now(),
      name: entry.title, version: entry.version, resourceId: entry.id,
    })
  }
}

// Extensions can freeze payloads. Only copy fields along a path containing our marker.
function cleanPayload(payload: unknown, marker: string, reference: string, found: () => void) {
  function visit(value: unknown, user: boolean, root = false): unknown {
    if (typeof value === 'string' && value.includes(marker)) {
      if (user && value.includes(reference + marker)) found()
      return value.replaceAll(marker, '')
    }
    if (Array.isArray(value)) {
      const items = value.map(item => visit(item, user))
      return items.some((item, index) => item !== value[index]) ? items : value
    }
    if (!value || typeof value !== 'object') return value
    const fields = value as Record<string, unknown>
    let result = fields
    const isUser = 'role' in fields ? fields.role === 'user' : user
    const names = root ? ['messages', 'input', 'contents', 'system', 'instructions'] : ['content', 'parts', 'text']
    for (const name of names) {
      const next = visit(fields[name], isUser || (root && name === 'input' && typeof fields[name] === 'string'))
      if (next !== fields[name]) result = { ...result, [name]: next }
    }
    return result
  }
  return visit(payload, false, true)
}

export function memoryExtension(current: () => MemoryContext | undefined): ExtensionFactory {
  return pi => {
    pi.on('context', (event, ctx) => current()?.prepare(event, ctx.signal))
  }
}

export function attachMemoryObserver(agent: AgentSession['agent'], current: () => MemoryContext | undefined) {
  const stream = agent.streamFunction
  agent.streamFunction = (model, context, options) => {
    const observer = options?.signal && current()?.observe(options.signal)
    if (!observer) return stream(model, context, options)
    return stream(model, context, {
      ...options,
      onPayload: async (payload, model) => {
        const transformed = await options?.onPayload?.(payload, model)
        return observer.prepare(transformed === undefined ? payload : transformed)
      },
      onResponse: (response, model) => {
        if (response.status >= 200 && response.status < 300) observer.confirm()
        return options?.onResponse?.(response, model)
      },
      onProviderStreamEvent: (data, model) => {
        observer.confirm()
        return options?.onProviderStreamEvent?.(data, model)
      },
    })
  }
}
