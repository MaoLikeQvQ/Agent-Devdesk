import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { constants } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer, type Server } from 'node:https'
import { join } from 'node:path'
import type { TLSSocket } from 'node:tls'
import type { ComputeTransportState } from '@agent-devdesk/contracts'
import { allowedHost, discover, localHosts, parseAddress, validName, type Device } from './transport-discovery.js'
import { forward, handshake, identify, identity, readMessage, readSaved, save, send, type Identity, type Peer } from './transport-wire.js'

export interface ComputeTransportOptions {
  dataDir: string
  name: string
  handle: (peerId: string, path: string, request: Request) => Promise<Response>
  onRevoke?: (id:string) => void
  onChange?: () => void
  onPeerChange?: (peerId: string) => void
  loopbackOnly?: boolean
}

type Pending = Peer & ComputeTransportState['pending'][number] & { session: string; accepted: boolean }
const publicInfo = ({ id, name, address }: Device) => ({ id, name, address })
const isBusinessRoute = (method: string, path: string) =>
  (method === 'GET' && path === '/resources') || (method === 'POST' && path === '/infer')

export class ComputeTransport {
  private readonly file: string
  private invalidIdentity = false
  private readonly loopback: boolean
  private name: string
  private local?: Identity
  private port = 0
  private advertise = false
  private active?: AbortController
  private timer?: NodeJS.Timeout
  private servers = new Map<string, Server>()
  private discovery: ReturnType<typeof discover>[] = []
  private discovered = new Map<string, { device: Device; expires: number }>()
  private peers = new Map<string, Peer>()
  private pending = new Map<string, Pending>()
  private connections = new Map<string, AbortController>()
  private online = new Set<string>()
  private streams = new Set<ServerResponse>()
  private incoming = new Map<ServerResponse, string>()
  private serving = new Set<ServerResponse>()
  private permissions = new Map<string, AbortController>()
  private transition = Promise.resolve()

  constructor(private readonly options: ComputeTransportOptions) {
    this.name = options.name
    this.loopback = !!options.loopbackOnly
    this.file = join(options.dataDir, 'compute-transport.json')
    try {
      const state = readSaved(this.file)
      if (!state) return
      this.local = state.identity
      this.port = state.port
      for (const peer of state.peers) this.peers.set(peer.id, peer)
    } catch {
      // A damaged identity must not prevent unrelated local projects from starting.
      this.invalidIdentity = true
      this.peers.clear()
      this.local = undefined
    }
  }

  snapshot(): ComputeTransportState {
    return {
      enabled: !!this.active, id: this.local?.id ?? '', name: this.name,
      addresses: [...this.servers.keys()].map(host => host + ':' + this.port),
      discovered: [...this.discovered.values()].map(item => publicInfo(item.device))
        .filter(device => !this.peers.has(device.id) && !this.pending.has(device.id)),
      peers: [...this.peers.values()].map(peer => ({ ...publicInfo(peer), online: this.online.has(peer.id) })),
      pending: [...this.pending.values()].map(({ code, incoming, confirmed, expiresAt, ...peer }) =>
        ({ ...publicInfo(peer), code, incoming, confirmed, expiresAt })),
    }
  }

  setName(name: string) {
    if (!validName(name)) throw new Error('请检查设备名称')
    this.name = name
    for (const dns of this.discovery) dns.publish(this.advertise, name)
    this.options.onChange?.()
  }

  private persist() {
    if (this.local) save(this.file, { identity: this.local, port: this.port, peers: [...this.peers.values()] })
  }

  private serialize(action: () => Promise<void>) {
    const next = this.transition.then(action)
    this.transition = next.catch(() => {})
    return next
  }

  enable(advertise = true) {
    return this.serialize(async () => {
      if (this.invalidIdentity) throw new Error('配对记录无法读取，请检查本机算力设置目录')
      if (!this.active) {
        this.local ??= await identity()
        const hosts = localHosts(this.loopback)
        if (hosts.length === 0) throw new Error('未发现可用的局域网 IPv4 接口')
        try {
          for (const host of hosts) {
            await this.listen(host)
            if (!this.loopback) this.discovery.push(discover({
              id: this.local.id, name: this.name, address: host + ':' + this.port,
            }, device => this.found(device)))
          }
          this.persist()
          this.active = new AbortController()
          this.timer = setInterval(() => this.tick(), 3000)
          this.tick()
        } catch (error) {
          await this.stop()
          throw error
        }
      }
      if (this.advertise && !advertise) {
        for (const response of this.serving) response.destroy()
      }
      const changed = this.advertise !== advertise
      this.advertise = advertise
      if (changed) this.notify()
      for (const dns of this.discovery) dns.publish(advertise, this.name)
      this.options.onChange?.()
    })
  }

  disable() { return this.serialize(() => this.stop()) }
  close() { return this.disable() }

  private async stop() {
    this.active?.abort()
    this.active = undefined
    this.advertise = false
    clearInterval(this.timer)
    for (const dns of this.discovery) dns.close()
    this.discovery = []
    this.discovered.clear()
    this.pending.clear()
    this.online.clear()
    this.connections.clear()
    this.permissions.clear()
    const closing = [...this.servers.values()].map(server => new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    }))
    this.servers.clear()
    await Promise.all(closing)
    this.options.onChange?.()
  }

  private async listen(host: string) {
    if (!this.local) throw new Error('缺少设备证书')
    const server = createServer({
      key: this.local.key, cert: this.local.cert, minVersion: 'TLSv1.3',
      requestCert: true, rejectUnauthorized: false, secureOptions: constants.SSL_OP_NO_TICKET,
      handshakeTimeout: 5000, headersTimeout: 10_000, requestTimeout: 30_000,
    }, (req, res) => {
      this.route(req, res).catch(() => {
        if (res.headersSent) res.destroy()
        else res.writeHead(400).end()
      })
    })
    server.maxConnections = 64
    server.maxRequestsPerSocket = 1
    server.setTimeout(120_000)
    const bind = (port: number) => new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    try { await bind(this.port) } catch (error) {
      if (this.servers.size || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
      await bind(0)
    }
    const endpoint = server.address()
    if (!endpoint || typeof endpoint === 'string') throw new Error('无法绑定局域网接口')
    this.port = endpoint.port
    this.servers.set(host, server)
  }

  private found(device: Device) {
    if (!this.discovered.has(device.id) && this.discovered.size >= 128) return
    const previous = this.discovered.get(device.id)?.device
    this.discovered.set(device.id, { device, expires: Date.now() + 45_000 })
    if (previous?.address !== device.address || previous.name !== device.name) this.options.onChange?.()
  }

  private tick() {
    let changed = false
    for (const [id, item] of this.discovered) if (item.expires < Date.now()) {
      this.discovered.delete(id)
      changed = true
    }
    for (const [id, item] of this.pending) if (item.expiresAt < Date.now()) {
      this.pending.delete(id)
      changed = true
    }
    for (const peer of this.peers.values()) this.watch(peer)
    if (changed) this.options.onChange?.()
  }

  private call(address: string, path: string, init: RequestInit, peer?: Peer) {
    if (!this.local || !this.active) throw new Error('请先开启局域网连接')
    const signals = [this.active.signal]
    if (init.signal) signals.push(init.signal)
    if (path !== '/events') signals.push(AbortSignal.timeout(path === '/infer' ? 600_000 : 8000))
    return send(this.local, this.loopback, address, path, init, AbortSignal.any(signals), peer)
  }

  async request(peerId: string, path: string, init: RequestInit = {}) {
    const peer = this.peers.get(peerId)
    if (!peer || !isBusinessRoute(init.method ?? 'GET', path)) throw new Error('设备未配对或请求不受支持')
    const permission = this.permissions.get(peerId) ?? new AbortController()
    this.permissions.set(peerId, permission)
    const combined = init.signal ? AbortSignal.any([permission.signal, init.signal]) : permission.signal
    return (await this.call(peer.address, path, { ...init, signal: combined }, peer)).reply
  }

  private addPending(peer: Peer, auth: { session: string; code: string }, incoming: boolean) {
    if (!this.active || peer.id === this.local?.id || this.peers.has(peer.id) || this.pending.has(peer.id)
      || this.pending.size >= 8 || !validName(peer.name)) throw new Error('设备不可配对或已有待处理请求')
    parseAddress(peer.address, this.loopback)
    this.pending.set(peer.id, { ...peer, session: auth.session, code: auth.code, incoming,
      confirmed: false, accepted: false, expiresAt: Date.now() + 120_000 })
    this.options.onChange?.()
  }

  async pair(address: string) {
    const { reply, remote, session, code } = await this.call(address, '/pair', {
      method: 'POST', body: JSON.stringify({ port: this.port, name: this.name }),
    })
    if (!reply.ok || !reply.body) throw new Error('设备未接受配对请求')
    const stream = Readable.fromWeb(reply.body as NodeReadableStream<Uint8Array>)
    const { name } = JSON.parse(await readMessage(stream, 1024))
    this.addPending({ ...remote, address, name }, { session, code }, false)
  }

  private accept(pairing: Pending) {
    if (!pairing.confirmed || !pairing.accepted) return
    if (this.pending.get(pairing.id) !== pairing || pairing.expiresAt <= Date.now()) throw new Error('配对请求已过期')
    const peer = { ...publicInfo(pairing), cert: pairing.cert }
    this.peers.set(peer.id, peer)
    try { this.persist() } catch (error) { this.peers.delete(peer.id); throw error }
    this.pending.delete(peer.id)
    this.watch(peer)
  }

  async confirm(id: string) {
    const pairing = this.pending.get(id)
    if (!pairing || pairing.expiresAt <= Date.now()) throw new Error('配对请求已过期')
    const { reply } = await this.call(pairing.address, '/confirm', { method: 'POST', body: pairing.session }, pairing)
    if (!reply.ok) throw new Error('对方未接受配对，请重新配对')
    pairing.confirmed = true
    this.accept(pairing)
    this.options.onChange?.()
  }

  private forget(id: string, except?: ServerResponse) {
    this.pending.delete(id)
    this.permissions.get(id)?.abort()
    this.permissions.delete(id)
    this.connections.get(id)?.abort()
    this.connections.delete(id)
    this.online.delete(id)
    for (const [res, peer] of this.incoming) if (peer === id && res !== except) res.destroy()
    if (this.peers.delete(id)) {
      this.persist()
      this.options.onRevoke?.(id)
    }
    this.options.onChange?.()
  }

  async reject(id: string) {
    const pairing = this.pending.get(id)
    if (!pairing) return
    this.forget(id)
    if (this.active) await this.call(pairing.address, '/reject', { method: 'POST', body: pairing.session }, pairing).catch(() => {})
  }

  async revoke(id: string) {
    const peer = this.peers.get(id)
    if (!peer) return
    this.forget(id)
    if (this.active) await this.call(peer.address, '/revoke', { method: 'POST' }, peer).catch(() => {})
  }

  notify() {
    for (const stream of this.streams) if (!stream.writableNeedDrain) stream.write('data: changed\n\n')
  }

  private watch(peer: Peer) {
    const { id } = peer
    if (this.connections.has(id) || !this.active) return
    const controller = new AbortController()
    this.connections.set(id, controller)
    const address = this.discovered.get(id)?.device.address ?? peer.address
    const run = async () => {
      const { reply } = await this.call(address, '/events', { signal: controller.signal }, peer)
      if (!reply.ok || !reply.body || controller.signal.aborted) return
      if (peer.address !== address) {
        peer.address = address
        this.persist()
      }
      this.online.add(id)
      this.options.onChange?.()
      this.options.onPeerChange?.(id)
      const reader = reply.body.pipeThrough(new TextDecoderStream()).getReader()
      let pending = ''
      try {
        while (!controller.signal.aborted) {
          const { done, value } = await reader.read()
          if (done) break
          pending += value
          const messages = pending.split('\n\n')
          pending = messages.pop()!
          if (pending.length > 4096) break
          if (messages.includes('data: changed')) this.options.onPeerChange?.(id)
        }
      } finally { await reader.cancel().catch(() => {}) }
    }
    // A disconnected peer stays paired. The next timer tick retries the pinned channel.
    void run().catch(() => {}).finally(() => {
      if (this.connections.get(id) !== controller) return
      this.connections.delete(id)
      if (this.online.delete(id)) this.options.onChange?.()
    })
  }

  private async route(req: IncomingMessage, res: ServerResponse) {
    const socket = req.socket as TLSSocket
    const host = socket.remoteAddress
    if (!this.active || !host || !allowedHost(host, this.loopback) || req.headers.origin) {
      res.writeHead(403).end()
      return
    }
    // A self-signed client cert is admitted for the pairing exchange only.
    // TLS proves private-key ownership. All business requests require a confirmed SHA-256 pin.
    const remote = identify(socket)
    const { id } = remote
    const method = req.method ?? ''
    const path = req.url ?? ''
    if (path === '/pair' && method === 'POST') {
      const { port, name } = JSON.parse(await readMessage(req, 1024))
      if (!Number.isInteger(port)) throw new Error('无效端口')
      this.addPending({ ...remote, name, address: host + ':' + port }, handshake(socket), true)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name: this.name }))
      return
    }
    if ((path === '/confirm' || path === '/reject') && method === 'POST') {
      const session = await readMessage(req, 128)
      const pairing = this.pending.get(id)
      if (!pairing || pairing.expiresAt <= Date.now() || session !== pairing.session) {
        res.writeHead(409).end()
        return
      }
      if (path === '/reject') this.forget(id)
      else {
        pairing.accepted = true
        this.accept(pairing)
        this.options.onChange?.()
      }
      res.writeHead(204).end()
      return
    }
    if (!this.peers.has(id)) {
      res.writeHead(403).end()
      return
    }
    this.incoming.set(res, id)
    res.once('close', () => this.incoming.delete(res))
    if (path === '/revoke' && method === 'POST') {
      this.forget(id, res)
      res.writeHead(204).end()
      return
    }
    if (path === '/events' && method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      this.streams.add(res)
      res.write(': ready\n\n')
      const heartbeat = setInterval(() => {
        if (res.writableNeedDrain) res.destroy()
        else res.write(': keepalive\n\n')
      }, 10_000)
      res.once('close', () => {
        clearInterval(heartbeat)
        this.streams.delete(res)
      })
      return
    }
    if (!isBusinessRoute(method, path) || !this.advertise) {
      res.writeHead(403).end()
      return
    }
    this.serving.add(res)
    try { await forward(id, path, req, res, this.options.handle) }
    finally { this.serving.delete(res) }
  }
}
