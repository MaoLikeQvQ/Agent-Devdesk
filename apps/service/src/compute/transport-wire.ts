import { X509Certificate, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { TLSSocket } from 'node:tls'
import { dirname } from 'node:path'
import { generate } from 'selfsigned'
import { parseAddress, type Device } from './transport-discovery.js'

export type Pin = { id: string; cert: string }
export type Peer = Device & Pin
export type Identity = Pin & { key: string }
export type Saved = { identity: Identity; port: number; peers: Peer[] }

function pin(cert: X509Certificate): Pin {
  return { id: cert.fingerprint256.replaceAll(':', '').toLowerCase(), cert: cert.toString() }
}

export function identify(socket: TLSSocket) {
  const cert = socket.getPeerX509Certificate()
  if (!cert || Date.now() < cert.validFromDate.getTime() || Date.now() > cert.validToDate.getTime())
    throw new Error('设备证书无效')
  return pin(cert)
}

// Both displays derive the short code independently from the same TLS connection.
// A relay terminating TLS produces a different code. Never transmit this code over the wire.
export function handshake(socket: TLSSocket) {
  const binding = socket.exportKeyingMaterial(32, 'EXPORTER-Agent-Devdesk-pair-v1', Buffer.alloc(0))
  return { code: (binding.readUInt32BE() % 1_000_000).toString().padStart(6, '0'), session: binding.subarray(4).toString('hex') }
}

export async function identity(): Promise<Identity> {
  const material = await generate([{ name: 'commonName', value: 'Agent-Devdesk' }], {
    keyType: 'ec', curve: 'P-256', algorithm: 'sha256',
    notBeforeDate: new Date(Date.now() - 300_000),
    notAfterDate: new Date(Date.now() + 10 * 365 * 86400_000),
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true },
      { name: 'extKeyUsage', clientAuth: true, serverAuth: true },
    ],
  })
  return { ...pin(new X509Certificate(material.cert)), key: material.private }
}

export function readSaved(file: string): Saved | undefined {
  if (!existsSync(file)) return
  const saved: Saved = JSON.parse(readFileSync(file, 'utf8'))
  if ([saved.identity, ...saved.peers].some(item => pin(new X509Certificate(item.cert)).id !== item.id))
    throw new Error('设备证书与配对记录不匹配')
  return saved
}

export function save(file: string, data: Saved) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = file + '.' + randomUUID()
  writeFileSync(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
  renameSync(temp, file)
}

const maxBytes = 32 * 1024 * 1024
export async function readMessage(input: AsyncIterable<Uint8Array>, limit = maxBytes) {
  let size = 0
  const chunks = []
  for await (const chunk of input) {
    size += chunk.byteLength
    if (size > limit) throw new Error('请求内容过大')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export async function forward(id: string, path: string, req: IncomingMessage, res: ServerResponse,
  handle: (id: string, path: string, request: Request) => Promise<Response>) {
  const cancel = new AbortController()
  res.once('close', () => cancel.abort())
  const body = req.method === 'POST' ? await readMessage(req) : undefined
  cancel.signal.throwIfAborted()
  const response = await handle(id, path, new Request('https://peer.invalid' + path, {
    method: req.method, signal: cancel.signal, body,
    headers: { 'content-type': 'application/json', accept: req.headers.accept ?? '*/*' },
  }))
  res.statusCode = response.status
  for (const header of ['content-type', 'retry-after']) {
    const value = response.headers.get(header)
    if (value) res.setHeader(header, value)
  }
  if (response.body) await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>), res, { signal: cancel.signal })
  else res.end()
}

export type Remote = { reply: Response; remote: Pin; session: string; code: string }
export async function send(local: Identity, loopbackOnly: boolean, address: string, path: string,
  init: RequestInit, signal: AbortSignal, peer?: Pin): Promise<Remote> {
  const { host, port } = parseAddress(address, loopbackOnly)
  if (!peer && path !== '/pair') throw new Error('请先配对')
  const headers = new Headers(init.headers)
  const body = init.body == null ? undefined : await new Response(init.body).bytes()
  if (body && body.byteLength > maxBytes) throw new Error('请求内容过大')
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const req = request({
      host, port, path, agent: false, method: init.method ?? 'GET', signal,
      key: local.key, cert: local.cert, minVersion: 'TLSv1.3', ca: peer?.cert,
      // Only the initial pairing exchange uses an unknown certificate.
      rejectUnauthorized: !!peer,
      checkServerIdentity: (_, cert) => pin(new X509Certificate(cert.raw)).id === peer?.id
        ? undefined : new Error('远程设备身份已变更'),
      headers: { 'content-type': 'application/json', accept: headers.get('accept') ?? '*/*' },
    }, res => {
      try {
        const socket = res.socket as TLSSocket
        const remote = identify(socket)
        if (peer && peer.id !== remote.id) throw new Error('远程设备身份已变更')
        const responseHeaders = new Headers()
        for (const header of ['content-type', 'retry-after']) {
          const value = res.headers[header]
          if (typeof value === 'string') responseHeaders.set(header, value)
        }
        const status = res.statusCode ?? 502
        const empty = [204, 205, 304].includes(status)
        if (empty) res.resume()
        const reply = new Response(empty ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>,
          { status, headers: responseHeaders })
        resolve({ remote, reply, ...handshake(socket) })
      } catch (error) { res.destroy(); reject(error) }
    })
    req.once('error', reject)
    req.setTimeout(path === '/infer' ? 120_000 : 30_000, () => req.destroy(new Error('设备连接超时')))
    req.end(body)
  })
}
