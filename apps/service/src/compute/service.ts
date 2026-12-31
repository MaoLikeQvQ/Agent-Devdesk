import type { WatchModelRequest } from '../engine/model-stream.js'
import type { RequestLogs } from '../privacy/request-logs.js'
import { logModelRequest } from '../privacy/request-log-fetch.js'
import { protectModelPayload } from "../privacy/credentials.js";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import {
  computeResourceSchema,
  computeSettingsSchema,
  type ClientInfo,
  type ComputeAction,
  type ComputeRemote,
  type ComputeSettings,
  type ComputeState,
  type ModelProtocol,
} from '@agent-devdesk/contracts'
import { AppError, type ModelSettings } from '../domain/domain.js'
import type { Catalog, LocalResource } from './catalog.js'
import { probeClients } from './clients.js'
import { Circuit, RateWindows } from './health.js'
import { readMessage } from './transport-wire.js'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeStream } from 'node:stream/web'
import { ComputeTransport } from './transport.js'
import { failure, inferenceSchema, portable, upstream, watch } from './proxy.js'

const defaults: ComputeSettings = {
  name: 'Devdesk',
  share: false,
  consume: false,
  sharedIds: [],
  projects: [],
  maxConcurrency: 2,
  reservePercent: 20,
  dailyRequests: 0,
  pauseWhenBusy: true,
  fallbackOnLimit: true,
  fallbackOnFailure: true,
  allowModelChange: false,
  fallbackModels: [],
  strategy: 'local',
  manualResource: null,
}
type Usage = ComputeState['usage'][number]
type Flight = {
  controller: AbortController
  peerId: string
  resourceId: string
  direction: Usage['direction']
}
type ModelRef = Pick<
  ModelSettings,
  'modelId' | 'protocol' | 'apiKey' | 'baseUrl' | 'pricing' | 'contextWindow'
>
const inventory = z.strictObject({
  version: z.literal(1),
  resources: z.array(computeResourceSchema).max(500),
})
const saved = z.strictObject({
  settings: computeSettingsSchema,
  revision: z.number().int().nonnegative(),
  date: z.string(),
  spent: z.number().int().nonnegative(),
  usage: z
    .array(
      z.strictObject({
        at: z.number(),
        direction: z.enum(['provide', 'consume']),
        peerId: z.string(),
        modelId: z.string(),
        status: z.number().int(),
        durationMs: z.number(),
      }),
    )
    .max(100),
})
const day = () => new Date().toLocaleDateString('sv-SE')
const expired = () => new AppError(409, 'COMPUTE_CHANGED', '算力设置已更新，请刷新后重试')

export class ComputeService {
  requestLogs?: RequestLogs
  private settings = defaults
  private revision = 0
  private date = day()
  private spent = 0
  private usage: Usage[] = []
  private clients: ClientInfo[] = []
  private readonly transport: ComputeTransport
  private readonly file: string
  private readonly lifetime = new AbortController()
  private readonly flights = new Set<Flight>()
  private readonly windows = new Map<string, RateWindows>()
  private readonly credentials = new Map<string, string>()
  private readonly circuits = new Map<string, Circuit>()
  private readonly inventories = new Map<string, ComputeRemote[]>()
  private readonly updates = new Map<string, Promise<void>>()
  private readonly queued = new Set<string>()
  private localActive = 0
  private poll?: NodeJS.Timeout
  private published = ''
  private saving = false
  private warning?: string
  private broken = false

  constructor(
    dataDir: string,
    private catalog: Catalog,
    loopbackOnly = false,
    private readonly updateGate?: import('../update-gate.js').UpdateGate,
  ) {
    const dir = join(dataDir, 'compute')
    this.file = join(dir, 'settings.json')
    if (existsSync(this.file)) {
      try {
        const raw = saved.parse(JSON.parse(readFileSync(this.file, 'utf8')))
        this.settings = raw.settings
        this.revision = raw.revision
        if (raw.date === day()) this.spent = raw.spent
        this.usage = raw.usage
      } catch {
        this.broken = true
        this.warning = '算力设置损坏，已停止共享。请检查本机配置文件。'
      }
    }
    this.transport = new ComputeTransport({
      dataDir: dir,
      name: this.settings.name,
      loopbackOnly,
      handle: (peer, path, request) => this.serve(peer, path, request),
      onRevoke: (peer) => this.forget(peer),
      onPeerChange: (peer) => {
        void this.refreshPeer(peer)
      },
    })
  }

  private forget(peerId: string) {
    this.abortWhere((f) => f.peerId === peerId)
    this.inventories.delete(peerId)
    for (const key of this.circuits.keys()) if (key.startsWith(peerId + ':')) this.circuits.delete(key)
    const projects = this.settings.projects.map((row) =>
      row.peers === 'all' ? row : { ...row, peers: row.peers.filter((id) => id !== peerId) },
    )
    const manualResource = this.settings.manualResource?.startsWith(peerId + ':')
      ? null
      : this.settings.manualResource
    this.settings = { ...this.settings, projects, manualResource }
    this.revision++
    this.persist()
  }

  private persist(settings = this.settings, revision = this.revision) {
    if (this.broken) throw new Error('算力设置文件不可用')
    const tmp = this.file + '.' + randomUUID()
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    writeFileSync(
      tmp,
      JSON.stringify({ settings, revision, date: this.date, spent: this.spent, usage: this.usage }),
      { mode: 0o600, flag: 'wx' },
    )
    renameSync(tmp, this.file)
  }

  async start() {
    if (this.broken) return
    try {
      await this.configure()
    } catch {
      this.warning = '局域网服务启动失败，请检查网络权限后重新保存。'
    }
  }
  async close() {
    this.lifetime.abort()
    clearInterval(this.poll)
    this.abortWhere(() => true)
    await this.transport.close()
  }
  private abortWhere(test: (item: Flight) => boolean) {
    for (const item of this.flights) if (test(item)) item.controller.abort()
  }
  private async configure() {
    const { name, share, consume } = this.settings
    clearInterval(this.poll)
    if (!consume) this.inventories.clear()
    this.transport.setName(name)
    if (!share && !consume) {
      await this.transport.disable()
      return
    }
    await this.transport.enable(share)
    this.publish()
    if (consume) void this.refresh()
    let ticks = 0
    this.poll = setInterval(() => {
      try {
        this.publish()
        if (++ticks % 10 === 0) void this.refresh()
      } catch {
        this.warning = '读取共享资源失败，请检查模型连接。'
      }
    }, 3000)
    this.poll.unref()
  }

  private circuit(key: string) {
    let health = this.circuits.get(key)
    if (!health) {
      health = new Circuit()
      this.circuits.set(key, health)
    }
    return health
  }
  private get usedToday() {
    if (this.date !== day()) {
      this.date = day()
      this.spent = 0
    }
    return this.spent
  }
  private get full() {
    return this.settings.dailyRequests > 0 && this.usedToday >= this.settings.dailyRequests
  }
  private get providing() {
    return [...this.flights].filter((f) => f.direction === 'provide').length
  }
  private get busy() {
    return (
      this.providing >= this.settings.maxConcurrency || (this.settings.pauseWhenBusy && this.localActive > 0)
    )
  }
  private quota(model: LocalResource) {
    const credential = createHash('sha256')
      .update(model.apiKey ?? '')
      .digest('hex')
    if (this.credentials.get(model.id) !== credential) {
      this.credentials.set(model.id, credential)
      this.circuits.delete(model.id)
      this.windows.set(model.id, new RateWindows())
    }
    return this.windows.get(model.id)!
  }
  private reserved(remaining: number | null) {
    return (
      this.settings.reservePercent === 100 ||
      (remaining !== null && remaining <= this.settings.reservePercent)
    )
  }
  private describe(model: LocalResource): ComputeState['local'][number] {
    const remainingPercent = this.quota(model).remaining()
    const health = this.circuit(model.id)
    return {
      id: model.id,
      name: model.name,
      source: model.source,
      modelId: model.modelId,
      protocol: model.protocol,
      price: model.pricing?.input ?? null,
      contextWindow: model.contextWindow ?? null,
      status: this.full
        ? 'exhausted'
        : this.reserved(remainingPercent)
          ? 'limited'
          : this.busy
            ? 'busy'
            : health.status,
      remainingPercent,
      cooldownUntil: health.until || null,
      active: this.providing,
      max: this.settings.maxConcurrency,
    }
  }
  private resources() {
    if (!this.settings.share) return []
    return this.catalog
      .models()
      .filter((m) => this.settings.sharedIds.includes(m.id))
      .map((m) => {
        const { name, ...item } = this.describe(m)
        return item
      })
  }
  private publish() {
    const resources = this.resources()
    this.abortWhere((f) => f.direction === 'provide' && !resources.some((r) => r.id === f.resourceId))
    const current = JSON.stringify(resources)
    if (current !== this.published) {
      this.published = current
      this.transport.notify()
    }
  }
  private async refreshPeer(peerId: string) {
    if (!this.settings.consume || this.lifetime.signal.aborted) return
    if (this.updates.has(peerId)) {
      this.queued.add(peerId)
      return this.updates.get(peerId)
    }
    const work = this.fetchInventory(peerId).finally(() => {
      this.updates.delete(peerId)
      if (this.queued.delete(peerId)) void this.refreshPeer(peerId)
    })
    this.updates.set(peerId, work)
    return work
  }
  private async fetchInventory(peerId: string) {
    try {
      const reply = await this.transport.request(peerId, '/resources', { signal: AbortSignal.timeout(6000) })
      if (!reply.ok || !reply.body) {
        await reply.body?.cancel()
        this.inventories.delete(peerId)
        return
      }
      const stream = Readable.fromWeb(reply.body as NodeStream<Uint8Array>)
      const { resources } = inventory.parse(JSON.parse(await readMessage(stream, 1024 * 1024)))
      for (const row of resources) {
        const key = peerId + ':' + row.id
        if (row.status === 'available' && this.circuits.get(key)?.status === 'unauthorized')
          this.circuits.delete(key)
      }
      if (this.settings.consume && this.transport.snapshot().peers.some((p) => p.id === peerId))
        this.inventories.set(
          peerId,
          resources.map((r) => ({ ...r, peerId, key: peerId + ':' + r.id })),
        )
    } catch {
      this.inventories.delete(peerId)
    }
  }
  private async refresh() {
    if (this.settings.consume)
      await Promise.all(
        this.transport
          .snapshot()
          .peers.filter((p) => p.online)
          .map((p) => this.refreshPeer(p.id)),
      )
  }
  private remote() {
    if (!this.settings.consume) return []
    return this.transport.snapshot().peers.flatMap((peer) =>
      (this.inventories.get(peer.id) ?? []).map((r) => {
        const health = this.circuit(r.key)
        const status = !peer.online ? 'offline' : health.status !== 'available' ? health.status : r.status
        return { ...r, status, cooldownUntil: health.until || r.cooldownUntil } as ComputeRemote
      }),
    )
  }
  state(): ComputeState {
    return {
      revision: this.revision,
      settings: this.settings,
      transport: this.transport.snapshot(),
      local: this.catalog.models().map((m) => this.describe(m)),
      remote: this.remote(),
      projects: this.catalog.projects(),
      usedToday: this.usedToday,
      usage: this.usage,
      clients: this.clients,
      warning: this.warning,
    }
  }
  async action(input: ComputeAction): Promise<ComputeState> {
    if (input.action === 'probe') this.clients = await probeClients(this.lifetime.signal)
    else if (input.action === 'refresh') await this.refresh()
    else if (input.action === 'save') {
      if (this.saving || input.revision !== this.revision) throw expired()
      const next = computeSettingsSchema.parse(input.settings)
      if (next.share) {
        const available = new Set(this.catalog.models().map((m) => m.id))
        if (next.sharedIds.some((id) => !available.has(id))) throw expired()
      }
      if (next.consume && next.strategy === 'manual' && !next.manualResource)
        throw new AppError(400, 'COMPUTE_RESOURCE', '请指定共享资源')
      this.saving = true
      try {
        this.persist(next, this.revision + 1)
        this.settings = next
        this.revision++
        this.warning = undefined
        // A permission change invalidates all outstanding grants, including old snapshots.
        this.abortWhere(() => true)
        await this.configure()
      } catch (error) {
        this.warning = '算力设置或局域网服务不可用，请检查设备权限后重新保存。'
        throw error
      } finally {
        this.saving = false
      }
    } else if (input.action === 'reset') {
      this.circuits.delete(input.resourceId)
      this.publish()
    } else if (input.action === 'revoke') {
      await this.transport.revoke(input.peerId)
    } else {
      if (!this.settings.share && !this.settings.consume)
        throw new AppError(403, 'COMPUTE_DISABLED', '请先启用算力共享或使用其他设备')
      if (input.action === 'pair') await this.transport.pair(input.address)
      else if (input.action === 'confirm') await this.transport.confirm(input.peerId)
      else await this.transport.reject(input.peerId)
    }
    return this.state()
  }

  private flight(
    direction: Usage['direction'],
    peerId: string,
    resourceId: string,
    modelId: string,
    source: AbortSignal,
  ) {
    const at = Date.now()
    const controller = new AbortController()
    const entry = { direction, peerId, resourceId, controller }
    this.flights.add(entry)
    const signal = AbortSignal.any([
      source,
      controller.signal,
      this.lifetime.signal,
      AbortSignal.timeout(600000),
    ])
    const finish = (status: number, retryAfter?: string | null) => {
      if (!this.flights.delete(entry)) return
      this.circuit(resourceId).finish(status, retryAfter)
      this.usage = [
        { direction, at, peerId, modelId, status, durationMs: Date.now() - at },
        ...this.usage,
      ].slice(0, 100)
      try {
        this.persist()
      } catch {
        this.warning = '使用记录写入失败，请检查存储空间。'
      }
    }
    return { signal, finish }
  }

  get hasActivity() { return this.flights.size > 0 || this.localActive > 0 }

  private async serve(peerId: string, path: string, request: Request) {
    if (!this.settings.share) return failure(403)
    if (path === '/resources' && request.method === 'GET')
      return Response.json({ version: 1, resources: this.resources() })
    if (path !== '/infer' || request.method !== 'POST') return failure(404)
    const body = inferenceSchema.safeParse(await request.json().catch(() => null))
    if (!body.success) return failure(400)
    const { resourceId, protocol, payload } = body.data
    if (
      request.signal.aborted ||
      !this.transport.snapshot().peers.some((peer) => peer.id === peerId) ||
      !this.settings.share ||
      !this.settings.sharedIds.includes(resourceId)
    )
      return failure(403)
    const model = this.catalog.models().find((m) => m.id === resourceId)
    if (
      !model ||
      model.protocol !== protocol ||
      payload.model !== model.modelId ||
      !portable(payload, protocol)
    )
      return failure(400)
    const quota = this.quota(model)
    if (this.updateGate?.frozen || this.full || this.busy || this.reserved(quota.remaining())) return failure(429, '3')
    const health = this.circuit(resourceId)
    if (!health.enter())
      return failure(429, String(Math.max(1, Math.ceil((health.until - Date.now()) / 1000))))
    const flight = this.flight('provide', peerId, resourceId, model.modelId, request.signal)
    try {
      // Reserve before sending so simultaneous requests cannot overspend the allowance.
      this.spent = this.usedToday + 1
      this.persist()
      const res = await upstream(model, protectModelPayload(payload, model.apiKey), flight.signal)
      quota.observe(res.headers)
      if (!res.ok || !res.body || !res.headers.get('content-type')?.includes('text/event-stream')) {
        const status = res.ok || res.status < 400 ? 502 : res.status
        const retry = res.headers.get('retry-after')
        await res.body?.cancel()
        flight.finish(status, retry)
        return failure(status, retry)
      }
      return watch(
        new Response(res.body, { headers: { 'content-type': 'text/event-stream' } }),
        flight.signal,
        flight.finish,
        protocol,
      )
    } catch {
      const status = flight.signal.aborted && flight.signal.reason?.name !== 'TimeoutError' ? 499 : 502
      flight.finish(status)
      return failure(status)
    }
  }

  /** Resolved per turn, never cached in the SDK across a permission change. */
  canUse(projectId: string) {
    return (
      this.settings.consume &&
      !!this.settings.projects.find((row) => row.projectId === projectId)?.peers.length &&
      this.catalog.projects().some((row) => row.id === projectId)
    )
  }
  fetchFor(
    projectId: string,
    model: ModelRef,
    local: typeof fetch = fetch,
    sessionId = '',
    logSessionId = sessionId,
    watchRemote?: WatchModelRequest,
  ): typeof fetch | undefined {
    const enabled = this.canUse(projectId)
    if (!enabled && !this.settings.share) return
    return async (input, init) => {
      const request = new Request(input, init)
      if (!enabled || !this.canUse(projectId) || request.method !== 'POST')
        return this.localRequest(local, request, this.match(model))
      return this.route(projectId, model, local, request, sessionId, logSessionId, watchRemote)
    }
  }
  private match(model: ModelRef) {
    return this.catalog
      .models()
      .find(
        (row) =>
          row.protocol === model.protocol &&
          row.baseUrl === model.baseUrl &&
          row.modelId === model.modelId &&
          row.apiKey === model.apiKey,
      )
  }
  private async localRequest(local: typeof fetch, request: Request, model?: LocalResource) {
    this.localActive++
    const release = () => {
      this.localActive--
    }
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(600_000)])
      const response = await local(request, { signal })
      if (model) this.quota(model).observe(response.headers)
      if (response.ok && response.body) return watch(response, signal, release)
      release()
      return response
    } catch (error) {
      release()
      throw error
    }
  }

  private candidates(projectId: string, model: ModelRef, sessionId: string) {
    const policy = this.settings
    const peers = policy.projects.find((project) => project.projectId === projectId)?.peers
    if (!policy.consume || !peers || !this.catalog.projects().some((row) => row.id === projectId)) return []
    const choices = this.remote().filter(
      (r) =>
        r.status === 'available' &&
        (peers === 'all' || peers.includes(r.peerId)) &&
        r.protocol === model.protocol &&
        (r.modelId === model.modelId ||
          (policy.allowModelChange && policy.fallbackModels.includes(r.modelId))) &&
        (policy.strategy !== 'manual' || r.key === policy.manualResource),
    )
    const rank = (r: ComputeRemote) => (policy.strategy === 'cost' ? (r.price ?? Infinity) : r.active / r.max)
    const affinity = (r: ComputeRemote) =>
      createHash('sha256')
        .update(sessionId + r.key)
        .digest()
        .readUInt32BE()
    return choices.sort(
      (a, b) =>
        Number(b.modelId === model.modelId) - Number(a.modelId === model.modelId) ||
        rank(a) - rank(b) ||
        affinity(a) - affinity(b),
    )
  }

  private async route(
    projectId: string,
    model: ModelRef,
    local: typeof fetch,
    request: Request,
    sessionId: string,
    logSessionId: string,
    watchRemote?: WatchModelRequest,
  ): Promise<Response> {
    const policy = this.settings
    const revision = this.revision
    const signal = request.signal
    const body = await request.clone().text()
    const payload = JSON.parse(body)
    const manual = policy.strategy === 'manual'
    if (payload.model !== model.modelId || !portable(payload, model.protocol)) {
      if (manual) return failure(400)
      return this.localRequest(local, request)
    }
    const choices = this.candidates(projectId, model, sessionId)
    const preferred = choices[0]
    const remoteFirst =
      manual ||
      (!!preferred &&
        preferred.modelId === model.modelId &&
        ((policy.strategy === 'idle' && this.localActive > preferred.active) ||
          (policy.strategy === 'cost' &&
            preferred.price != null &&
            preferred.price < (model.pricing?.input ?? Infinity))))
    const matched = this.match(model)
    if (matched) this.quota(matched)
    const localKey =
      matched?.id ?? 'local:' + createHash('sha256').update(JSON.stringify(model)).digest('hex')
    const attempts: (ComputeRemote | null)[] = manual
      ? choices
      : remoteFirst
        ? [...choices, null]
        : [null, ...choices]
    let failed: Response | undefined
    for (const node of attempts) {
      signal.throwIfAborted()
      if (revision !== this.revision) break
      let response: Response
      if (!node) {
        const circuit = this.circuit(localKey)
        if (!circuit.enter()) {
          if (circuit.limited ? policy.fallbackOnLimit : policy.fallbackOnFailure) continue
          return failure(circuit.limited ? 429 : circuit.status === 'unauthorized' ? 401 : 503)
        }
        try {
          response = await this.localRequest(local, request, matched)
          circuit.finish(response.status, response.headers.get('retry-after'))
        } catch (error) {
          circuit.finish(signal.aborted ? 499 : 502)
          if (signal.aborted || !policy.fallbackOnFailure) throw error
          response = failure(502)
        }
      } else {
        if (
          !this.candidates(projectId, model, sessionId).some((r) => r.key === node.key) ||
          !this.circuit(node.key).enter()
        )
          continue
        const active = this.flight('consume', node.peerId, node.key, node.modelId, signal)
        try {
          const outbound = { ...protectModelPayload(payload, model.apiKey), model: node.modelId }
          // Observe requests made by this workspace only. Peers borrowing this
          // machine's capacity must never have their payloads logged here.
          const dispatch = () => this.transport.request(node.peerId, '/infer', {
            method: 'POST',
            signal: active.signal,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ resourceId: node.id, protocol: node.protocol, payload: outbound }),
          })
          const send = watchRemote ? () => watchRemote(dispatch) : dispatch
          response = this.requestLogs?.enabled
            ? await logModelRequest(this.requestLogs, node.modelId, model.apiKey, JSON.stringify(outbound), active.signal, send,
              logSessionId ? { projectId, sessionId: logSessionId } : undefined)
            : await send()
          if (
            response.ok &&
            response.body &&
            response.headers.get('content-type')?.includes('text/event-stream')
          )
            return watch(response, active.signal, active.finish, node.protocol)
          if (response.ok) {
            await response.body?.cancel()
            response = failure(502)
          }
          active.finish(response.status, response.headers.get('retry-after'))
        } catch {
          active.finish(active.signal.aborted && active.signal.reason?.name !== 'TimeoutError' ? 499 : 502)
          signal.throwIfAborted()
          response = failure(502)
        }
      }
      if (response.ok) return response
      const fallback =
        response.status === 429 || response.status === 402
          ? policy.fallbackOnLimit
          : policy.fallbackOnFailure && (response.status >= 500 || [401, 403, 408].includes(response.status))
      if (!fallback || node === attempts.at(-1)) return response
      await response.body?.cancel()
      failed = failure(response.status, response.headers.get('retry-after'))
    }
    return failed ?? failure(503)
  }
}
