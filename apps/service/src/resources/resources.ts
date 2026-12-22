import type { ChatReference } from '@agent-devdesk/contracts/engine/contracts.js'
import type { AgentHarness, AgentTarget, MemoryEntry, MemoryProposal, ResourceUse, Skill } from '@agent-devdesk/contracts'
import { randomUUID } from 'node:crypto'
import { relative, isAbsolute, sep } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { AppError, now } from '../domain/domain.js'
import type { Store } from '../storage/store.js'
import { readText } from '../workspace/files.js'
import { MemoryContext } from './memory-context.js'
import { registerSkillRoutes } from './skills.js'
import { workspaceProposal, type ProposalLink } from './workspace-proposal.js'
import type { MemoryProposal as EngineProposal } from '@agent-devdesk/contracts/engine/memory.js'
import type { MemoryService } from '../engine/memory.js'

const target = z.enum(['main', 'taskLead', 'worker'])
const scope = z.object({ projectId: z.string().uuid().nullable(), target })
const version = z.number().int().nonnegative()
export const memory = scope.extend({
  id: z.string().uuid().optional(), version,
  createdAt: z.string().optional(), updatedAt: z.string().optional(),
  title: z.string().trim().min(1).max(500), content: z.string().max(50000),
  category: z.enum(['fact', 'decision', 'preference', 'procedure']), enabled: z.boolean(),
}).strict()
const ids = z.array(z.string().min(1)).max(100).refine(values => new Set(values).size === values.length)
const harness = scope.extend({
  version, instructions: z.string().max(16000), globalMemory: z.boolean(), projectMemory: z.boolean(),
  inheritSkills: z.boolean(), skillIds: ids, delegatedSkillIds: ids,
}).strict()
type Scope = z.infer<typeof scope>
export const owner = (input: Scope) => (input.projectId ?? 'global') + '/' + input.target

function records<T>(store: Store, kind: string, key: string, limit = -1) {
  const rows = store.db.prepare('SELECT body FROM records WHERE kind=? AND owner=? ORDER BY rowid DESC LIMIT ?')
    .all(kind, key, limit) as { body: string }[]
  return rows.map(row => JSON.parse(row.body) as T)
}

function readHarness(store: Store, input: Scope): AgentHarness {
  return records<AgentHarness>(store, 'harness', owner(input))[0] ?? {
    target: input.target, projectId: input.projectId, instructions: '', globalMemory: true, projectMemory: true,
    inheritSkills: true, skillIds: [], delegatedSkillIds: [], version: 0,
  }
}

export function requireVersion(actual: number | undefined, expected: number) {
  if (actual !== expected) throw new AppError(409, 'RESOURCE_CHANGED', '资源已更新或删除，请保留草稿并重新打开')
}

function saveMemory(store: Store, entry: z.infer<typeof memory>) {
  const key = owner(entry)
  const current = entry.id ? records<MemoryEntry>(store, 'memory', key).find(item => item.id === entry.id) : undefined
  requireVersion(entry.id ? current?.version : 0, entry.version)
  const stamp = now()
  const saved = { ...entry, createdAt: current?.createdAt ?? stamp, updatedAt: stamp, id: entry.id ?? randomUUID(), version: entry.version + 1 }
  store.db.prepare('INSERT OR REPLACE INTO records VALUES (?,?,?,?)').run('memory', saved.id, key, JSON.stringify(saved))
  return saved
}

function removeMemory(store: Store, input: Scope & { id: string; version: number }) {
  const result = store.db.prepare("DELETE FROM records WHERE kind='memory' AND owner=? AND id=? AND json_extract(body,'$.version')=?")
    .run(owner(input), input.id, input.version)
  requireVersion(result.changes, 1)
}

export function visibleMemories(store: Store, input: Scope, profile: AgentHarness) {
  return [
    ...(profile.projectMemory ? records<MemoryEntry>(store, 'memory', owner(input)) : []),
    ...(profile.globalMemory ? records<MemoryEntry>(store, 'memory', owner({ projectId: null, target: input.target })) : []),
  ].filter(entry => entry.enabled)
}

export function roleMemoryEntry(entry: MemoryEntry): import('@agent-devdesk/contracts/engine/memory.js').MemoryEntry {
  return {
    id: entry.id, title: entry.title, version: entry.version, content: entry.content, type: entry.category,
    role: entry.target, scope: entry.projectId ? 'project' : 'global',
    createdAt: entry.createdAt ?? '', updatedAt: entry.updatedAt ?? '',
  }
}

export function registerResourceRoutes(app: FastifyInstance, store: Store, data: string) {
  registerSkillRoutes(app, store, data)
  function validate(input: Scope) {
    if (input.projectId) store.project(input.projectId)
    return owner(input)
  }
  function validateSession(projectId: string, sessionId: string) {
    const session = store.session(sessionId)
    if ((session.projectId ?? 'ungrouped') !== projectId || session.target !== 'main') {
      throw new AppError(403, 'MEMORY_FORBIDDEN', '请在原主会话操作')
    }
  }
  function withAvailability(items: ResourceUse[]) {
    const check = store.db.prepare("SELECT 1 FROM records WHERE kind='memory' AND id=? AND owner=?")
    // Every request is scoped to one project. Only open the service for
    // receipts that actually refer to the new memory or knowledge store.
    let service: MemoryService | undefined
    return items.map(item => {
      const source = item.memory ?? item.summary
      if (source && (source.id.startsWith('K') || source.id.startsWith('M-'))) {
        service ??= store.workspaceMemory?.(item.projectId === 'ungrouped' ? null : item.projectId)
        if (source.id.startsWith('K'))
          return { ...item, available: !!service?.knowledge?.hasSource(source.id, source.version) }
        try {
          const entry = service?.get(source.id)
          return { ...item, available: entry?.role === source.target && entry.scope === (source.projectId ? 'project' : 'global') }
        } catch (error) {
          if (!(error instanceof AppError && error.code === 'MEMORY_NOT_FOUND')) throw error
          return { ...item, available: false }
        }
      }
      return source ? { ...item, available: !!check.get(source.id, owner(source)) } : item
    })
  }
  app.get('/api/sessions/:id/memory', (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params)
    const { projectId } = z.object({ projectId: z.union([z.string().uuid(), z.literal('ungrouped')]) }).strict().parse(request.query)
    validateSession(projectId, id)
    reply.header('Cache-Control', 'no-store')
    const key = owner({ projectId, target: 'main' })
    const rows = store.db.prepare(`SELECT kind, body FROM records WHERE kind IN ('memoryProposal','memoryProposalLink','resourceUse')
      AND owner=? AND json_extract(body,'$.sessionId')=? ORDER BY rowid DESC`).all(key, id) as { kind: string; body: string }[]
    const proposals: MemoryProposal[] = []
    const usage: ResourceUse[] = []
    let pending: Map<string, EngineProposal> | undefined
    for (const row of rows) {
      if (row.kind === 'memoryProposal') {
        const item = JSON.parse(row.body) as MemoryProposal
        if (item.status === 'pending' && item.expiresAt && Date.parse(item.expiresAt) > Date.now()) proposals.push(item)
      } else if (row.kind === 'memoryProposalLink') {
        const link = JSON.parse(row.body) as ProposalLink
        if (projectId === 'ungrouped' || link.projectId !== projectId || link.sessionId !== id || Date.parse(link.expiresAt) <= Date.now()) continue
        pending ??= new Map(store.workspaceMemory?.(projectId)?.pendingProposals(id).map(item => [item.id, item]))
        const item = pending.get(link.id)
        if (item) proposals.push(workspaceProposal(link, item))
      } else {
        const item = JSON.parse(row.body) as ResourceUse
        if (item.memory || item.summary || item.collection) usage.push(item)
      }
    }
    return { proposals, usage: withAvailability(usage) }
  })
  app.get('/api/tasks/:id/resources', request => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params)
    const { projectId } = store.task(id)
    const rows = store.db.prepare(`SELECT body FROM records
      WHERE kind='resourceUse' AND json_extract(body, '$.taskId')=? AND json_extract(body, '$.projectId')=?
      ORDER BY rowid DESC`).all(id, projectId) as { body: string }[]
    return withAvailability(rows.map(row => JSON.parse(row.body) as ResourceUse))
  })
  app.get('/api/resources', request => {
    const input = scope.extend({ projectId: z.string().uuid().optional().transform(value => value ?? null) }).parse(request.query)
    const key = validate(input)
    const profile = readHarness(store, input)
    const inherited = input.projectId && !profile.version
    return {
      proposals: input.projectId ? records<MemoryProposal>(store, 'memoryProposal', key).filter(item => item.status === 'pending' && !item.expiresAt) : [],
      memories: records<MemoryEntry>(store, 'memory', key),
      harness: inherited ? { ...readHarness(store, { ...input, projectId: null }), ...input, version: 0 } : profile,
      usage: input.projectId ? records<ResourceUse>(store, 'resourceUse', key, 100) : [],
    }
  })
  app.post('/api/resources/memory', request => store.db.transaction(() => {
    const entry = memory.parse(request.body)
    validate(entry)
    return saveMemory(store, entry)
  })())
  app.post('/api/resources/memory/remove', request => {
    const input = scope.extend({ id: z.string().uuid(), version }).parse(request.body)
    validate(input)
    removeMemory(store, input)
    return { ok: true }
  })
  app.post('/api/resources/memory/review', request => store.db.transaction(() => {
    const input = scope.extend({
      projectId: z.string().uuid(), sessionId: z.string().uuid().optional(),
      id: z.union([z.string().uuid(), z.string().regex(/^MP-[0-9a-f-]{36}$/)]), decision: z.enum(['accepted', 'rejected']),
    }).strict().parse(request.body)
    const key = validate(input)
    if (input.id.startsWith('MP-')) {
      const row = store.db.prepare("SELECT body FROM records WHERE kind='memoryProposalLink' AND owner=? AND id=?")
        .get(key, input.id) as { body: string } | undefined
      const link: ProposalLink | undefined = row && JSON.parse(row.body)
      if (!link || input.target !== 'main' || link.sessionId !== input.sessionId || link.projectId !== input.projectId ||
          !(Date.parse(link.expiresAt) > Date.now()))
        throw new AppError(409, 'PROPOSAL_CHANGED', '提议已过期或不属于此会话')
      validateSession(input.projectId, link.sessionId)
      const service = store.workspaceMemory?.(input.projectId)
      if (!service) throw new AppError(409, 'MEMORY_UNAVAILABLE', '当前项目记忆暂不可用，请稍后重试')
      const proposal = service.proposal(link.id)
      const accept = input.decision === 'accepted'
      if (accept) {
        const profile = effectiveHarness(store, input)
        const entry = proposal.after ?? proposal.before
        if (!(entry?.scope === 'global' ? profile.globalMemory : profile.projectMemory))
          throw new AppError(403, 'MEMORY_DISABLED', '该范围已关闭记忆')
      }
      service.decide(link.id, link.sessionId, accept)
      return { ...workspaceProposal(link, proposal), status: input.decision, reviewedAt: now() }
    }
    const row = store.db.prepare("SELECT body FROM records WHERE kind='memoryProposal' AND owner=? AND id=?")
      .get(key, input.id) as { body: string } | undefined
    const proposal: MemoryProposal | undefined = row && JSON.parse(row.body)
    if (!proposal || proposal.status !== 'pending') throw new AppError(409, 'PROPOSAL_CHANGED', '提议不存在或已处理，请刷新')
    if (proposal.expiresAt) {
      if (input.target !== 'main' || !input.sessionId || proposal.sessionId !== input.sessionId ||
        !(Date.parse(proposal.expiresAt) > Date.now())) {
        throw new AppError(409, 'PROPOSAL_CHANGED', '提议已过期或不属于此会话')
      }
      validateSession(input.projectId, input.sessionId)
    }
    if (input.decision === 'accepted') {
      const { before, after } = proposal
      if (after) saveMemory(store, { ...after, id: before?.id, version: before?.version ?? 0 })
      else if (before) removeMemory(store, before)
    }
    proposal.status = input.decision
    proposal.reviewedAt = now()
    store.db.prepare("UPDATE records SET body=? WHERE kind='memoryProposal' AND owner=? AND id=?")
      .run(JSON.stringify(proposal), key, input.id)
    return proposal
  })())
  app.post('/api/resources/harness', request => store.db.transaction(() => {
    const entry = harness.parse(request.body)
    const key = validate(entry)
    requireVersion(readHarness(store, entry).version, entry.version)
    store.resolveSkills(entry.skillIds, entry.projectId, true, readHarness(store, entry).skillIds)
    if (entry.delegatedSkillIds.some(id => entry.target !== 'worker' || !entry.skillIds.includes(id))) {
      throw new AppError(400, 'SKILL_INVALID', '只能委派已分配给 Worker 的 Skill')
    }
    const saved = { ...entry, version: entry.version + 1 }
    store.db.prepare('INSERT OR REPLACE INTO records VALUES (?,?,?,?)').run('harness', key, key, JSON.stringify(saved))
    return saved
  })())
}

type Input = {
  projectId: string
  target: AgentTarget
  runId: string
  sessionId?: string
  taskId?: string
  skills: Skill[]
  text?: string
  recallQuery?: string
  references?: ChatReference[]
  delegatedSkillIds?: string[]
}

export function effectiveHarness(store: Store, input: Pick<Input, 'projectId' | 'target'>) {
  store.project(input.projectId)
  const local = readHarness(store, input)
  return local.version ? local : readHarness(store, { target: input.target, projectId: null })
}

export function availableResources(store: Store, input: Pick<Input, 'projectId' | 'target' | 'skills'>) {
  const profile = effectiveHarness(store, input)
  // Explicit Harness selections override inherited entries of the same name.
  const skills = new Map((profile.inheritSkills ? input.skills : []).map(skill => [skill.name, skill]))
  const assigned = store.resolveSkills(profile.skillIds, input.projectId)
  for (const id of profile.skillIds) {
    if (id.startsWith('external-') && !assigned.some(skill => skill.id === id)) {
      const missing = store.externalSkills.remembered(id, input.projectId)
      if (missing) skills.delete(missing.name)
    }
  }
  for (const skill of assigned) skills.set(skill.name, skill)
  return { profile, skills: [...skills.values()] }
}

export function checkSkill(skills: Skill[], ref: Extract<ChatReference, { kind: 'skill' }>) {
  if (!skills.some(skill => skill.id === ref.id && skill.name === ref.name))
    throw new AppError(400, 'INVALID_REFERENCE', '$' + ref.name + '：该技能已不可用，请重新选择')
}

export function prepareResources(store: Store, input: Input) {
  const { projectId, target, taskId, runId, sessionId } = input
  const { profile, skills } = availableResources(store, input)
  const blocks = [profile.instructions.trim()].filter(Boolean)
  const queue: ResourceUse[] = []
  const base = { projectId, target, taskId, runId, sessionId, createdAt: now() }
  if (profile.version) queue.push({ ...base, source: 'harness', resourceId: owner(profile), name: target, version: profile.version })
  const references = new Set<string>()
  if (input.references) {
    for (const ref of input.references) {
      if (ref.kind !== 'skill') continue
      checkSkill(skills, ref)
      references.add(ref.name)
    }
  } else {
    // Older clients and tasks send plain text. An explicit empty list means the user unlinked the labels.
    for (const match of input.text?.matchAll(/(?:^|\s)\$([\p{L}\p{N}_-]+)/gu) ?? []) references.add(match[1])
  }
  const delegated = new Set(input.delegatedSkillIds ?? profile.delegatedSkillIds.filter(id => skills.some(skill => skill.id === id)))
  for (const id of delegated) {
    if (target !== 'worker' || !skills.some(skill => skill.id === id)) {
      throw new AppError(400, 'SKILL_INVALID', '委派的 Skill 不在 Worker 可用清单内')
    }
  }
  let skillBudget = 64000
  for (const skill of skills) {
    if (!delegated.has(skill.id) && !references.has(skill.name)) continue
    const { content } = readText(skill.path, 'SKILL.md')
    skillBudget -= content.length
    if (skillBudget < 0) throw new AppError(422, 'SKILL_SIZE', '引用的 Skill 说明合计超过 64000 字符')
    blocks.push('【Skill ' + skill.name + '】\n' + content)
    queue.push({ ...base, source: delegated.has(skill.id) ? 'delegated' : 'reference', resourceId: skill.id, name: skill.name })
  }
  function record(item: ResourceUse) {
    store.db.prepare('INSERT INTO records VALUES (?,?,?,?)').run('resourceUse', randomUUID(), owner(input), JSON.stringify(item))
  }
  return {
    skills,
    memory: new MemoryContext(store, { projectId, target, taskId, runId, sessionId }, () => {
      const current = effectiveHarness(store, input)
      const entries = visibleMemories(store, input, current)
      const engine = store.workspaceMemory?.(projectId)
      if (!engine) return entries
      // The workspace task id belongs to a different scheduler. Its messages
      // can select project knowledge, never an engine task's private records.
      return engine.selectForRequest(target, input.recallQuery ?? input.text, undefined, {
        projectMemory: current.projectMemory, globalMemory: current.globalMemory,
        legacy: entries.map(roleMemoryEntry),
      })
    }),
    instructions: blocks.join('\n\n'),
    onResourcesUsed() {
      store.db.transaction(() => queue.forEach(record))()
      queue.length = 0
    },
    onSkillRead(path: string) {
      for (const skill of skills) {
        const file = relative(skill.path, path)
        if (!file || file === '..' || file.startsWith('..' + sep) || isAbsolute(file)) continue
        record({ ...base, source: 'read', resourceId: skill.id, name: skill.name, file, createdAt: now() })
        break
      }
    },
  }
}
