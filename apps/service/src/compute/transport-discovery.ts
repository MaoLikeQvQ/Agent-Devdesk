import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import mdns from 'multicast-dns'
import type { ComputeTransportState } from '@agent-devdesk/contracts'

export type Device = ComputeTransportState['discovered'][number]
const service = '_devdesk._tcp.local'

export function allowedHost(host: string, loopbackOnly = false) {
  if (!isIPv4(host)) return false
  if (loopbackOnly) return host === '127.0.0.1'
  const [a, b] = host.split('.').map(Number)
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

export function localHosts(loopbackOnly = false) {
  if (loopbackOnly) return ['127.0.0.1']
  const ips = Object.values(networkInterfaces()).flatMap(entries => entries ?? [])
    .filter(entry => !entry.internal && allowedHost(entry.address))
  return [...new Set(ips.map(entry => entry.address))]
}

export function parseAddress(address: string, loopbackOnly = false) {
  const [host, raw, extra] = address.split(':')
  if (extra !== undefined || !allowedHost(host, loopbackOnly) || !/^[1-9]\d{0,4}$/.test(raw)
    || Number(raw) > 65535) throw new Error('请填写局域网 IPv4 地址和端口')
  return { host, port: Number(raw) }
}

export function validName(name: unknown): name is string {
  return typeof name === 'string' && !!name.trim() && /^[^\p{C}]{1,64}$/u.test(name)
}

// Advertisements are hints only. Never trust a claimed address or use an mDNS name to bypass TLS pinning.
export function readAdvertisement(packet: mdns.ResponsePacket, host: string): Device | undefined {
  if (!allowedHost(host)) return
  const ptr = packet.answers.find(entry => entry.name === service && entry.type === 'PTR')
  if (ptr?.type !== 'PTR') return
  const records = [...packet.answers, ...packet.additionals].filter(entry => entry.name === ptr.data)
  const srv = records.find(entry => entry.type === 'SRV')
  const txt = records.find(entry => entry.type === 'TXT')
  if (!srv?.data.port || !txt || !Array.isArray(txt.data) || txt.data.length !== 2) return
  const [id, name] = txt.data.map(value => String(value))
  if (!/^[a-f0-9]{64}$/.test(id) || !validName(name)) return
  return { id, name, address: host + ':' + srv.data.port }
}

export function discover(device: Device, found: (device: Device) => void) {
  const { host, port } = parseAddress(device.address)
  const dns = mdns({ interface: host, bind: '0.0.0.0' })
  const label = 'desk-' + device.id.slice(0, 24)
  const instance = label + '.' + service
  let advertise = false
  let closed = false
  let lastSent = 0
  const announce = () => {
    if (!advertise || closed || Date.now() - lastSent < 500) return
    lastSent = Date.now()
    dns.respond({
      answers: [{ name: service, type: 'PTR', ttl: 45, data: instance }],
      additionals: [
        { name: instance, type: 'SRV', ttl: 45, data: { target: label + '.local', port, priority: 0, weight: 0 } },
        { name: instance, type: 'TXT', ttl: 45, data: [Buffer.from(device.id), Buffer.from(device.name)] },
        { name: label + '.local', type: 'A', ttl: 45, data: host },
      ],
    })
  }
  const query = () => dns.query([{ name: service, type: 'PTR' }])
  const timer = setInterval(query, 15_000)
  dns.on('ready', () => { if (!closed) { query(); announce() } })
  dns.on('error', () => { clearInterval(timer) }) // Manual addresses remain usable if the OS blocks multicast.
  dns.on('query', (packet, info) => {
    if (allowedHost(info.address) && packet.questions.some(q => q.name === service)) announce()
  })
  dns.on('response', (packet, info) => {
    const peer = readAdvertisement(packet, info.address)
    if (!closed && peer && peer.id !== device.id) found(peer)
  })
  return {
    publish(enabled: boolean, name: string) {
      advertise = enabled
      device.name = name
      announce()
    },
    close() {
      closed = true
      clearInterval(timer)
      dns.destroy()
    },
  }
}
