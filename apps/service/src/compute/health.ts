import type { ComputeResource } from '@agent-devdesk/contracts'

export function retryDelay(value: string | null, now: number) {
  if (!value) return 30_000
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now
  return Number.isFinite(delay) && delay >= 0 ? Math.max(1000, Math.min(delay, 8.64e15 - now)) : 30_000
}

/** One circuit per connection / peer. Only the first caller after a wait may try it. */
export class Circuit {
  private failures = 0
  private probing = false
  private unauthorized = false
  private step = 0
  limited = false
  until = 0
  constructor(private clock: () => number = Date.now) {}
  get status(): ComputeResource['status'] {
    if (this.unauthorized) return 'unauthorized'
    if (this.probing) return 'probing'
    return this.until > this.clock() ? 'cooldown' : 'available'
  }
  enter() {
    if (this.status !== 'available') return false
    this.probing = this.until > 0
    return true
  }
  finish(status: number, retryAfter: string | null = null) {
    const probe = this.probing
    this.probing = false
    if (status === 499) return
    if (status === 401 || status === 403) {
      this.limited = false
      this.unauthorized = true
    } else if (status === 429 || status === 402) {
      this.limited = true
      this.until = this.clock() + retryDelay(retryAfter, this.clock())
    } else if (status >= 500 || status === 408) {
      this.limited = false
      if (++this.failures >= 3 || probe) {
        this.until = this.clock() + [30_000, 60_000, 300_000, 900_000][Math.min(this.step++, 3)]
      }
    } else if (probe || !this.until) {
      this.limited = false
      this.until = this.step = this.failures = 0
    }
  }
}

function resetTime(value: string | null, now: number) {
  if (!value) return now + 60_000
  if (/^\d+$/.test(value)) {
    const n = Number(value)
    return n >= 1e12 ? n : n >= 1e9 ? n * 1000 : now + n * 1000
  }
  if (/^(?:\d+(?:\.\d+)?(?:ms|h|m|s))+$/.test(value)) {
    const units: Record<string, number> = { h: 3600000, m: 60000, s: 1000, ms: 1 }
    let end = now
    for (const [, count, unit] of value.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g))
      end += Number(count) * units[unit]
    return end
  }
  return Date.parse(value)
}

// A provider's short request/token windows are independent of subscription balances.
export class RateWindows {
  private windows = new Map<string, { percent: number; until: number }>()
  observe(headers: Headers, now = Date.now()) {
    for (const [prefix, kind] of [
      ['x-ratelimit-', 'requests'],
      ['x-ratelimit-', 'tokens'],
      ['anthropic-ratelimit-requests-', ''],
      ['anthropic-ratelimit-tokens-', ''],
    ]) {
      const read = (field: string) => headers.get(prefix + field + (kind ? '-' + kind : ''))
      const remaining = read('remaining')
      const limit = Number(read('limit'))
      if (
        !remaining ||
        !Number.isFinite(limit) ||
        limit <= 0 ||
        !(Number(remaining) >= 0 && Number(remaining) <= limit)
      )
        continue
      const end = resetTime(read('reset'), now)
      this.windows.set(prefix + kind, {
        percent: Math.floor((100 * Number(remaining)) / limit),
        until: Number.isFinite(end) ? end : now + 60000,
      })
    }
  }
  remaining(now = Date.now()) {
    const active = [...this.windows.values()].filter((row) => row.until > now)
    return active.length ? Math.min(...active.map((row) => row.percent)) : null
  }
}
