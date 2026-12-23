import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { BrowserSessions } from '../src/browser/sessions.js'
import type { BrowserInput } from '../src/browser/input.js'
import { startPublicBrowserProxy } from '../src/web-access/browser-proxy.js'
import { WebAccessService } from '../src/web-access/index.js'

async function site(handler: RequestListener) {
  const server = createServer(handler).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture port')
  return {
    url: new URL('http://127.0.0.1:' + address.port + '/'),
    close() { server.closeAllConnections(); server.close() },
  }
}

it('the public browser proxy rejects local HTTP and CONNECT requests before opening a socket', async () => {
  let connections = 0
  const local = await site((_, res) => { connections++; res.end('private') })
  const proxy = await startPublicBrowserProxy()
  const via = (method: string, path: string) => new Promise<number | undefined>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: new URL(proxy.url).port, method, path, agent: false })
    req.once('response', response => { response.resume(); resolve(response.statusCode) })
    req.once('connect', (response, socket) => { socket.destroy(); resolve(response.statusCode) })
    req.once('error', reject)
    req.end()
  })
  try {
    expect(await via('GET', local.url.href)).toBe(403)
    expect(await via('CONNECT', local.url.host)).toBe(403)
    expect(await via('CONNECT', '[::1]:443')).toBe(403)
    expect(await via('CONNECT', 'metadata.google.internal:443')).toBe(403)
    expect(connections).toBe(0)
  } finally { await proxy.close(); local.close() }
})

it('a local debug window cannot jump to a different origin and authorization covers idle handoffs', async () => {
  let leaked = 0
  const other = await site((_, res) => { leaked++; res.end('private') })
  const local = await site((req, res) => {
    if (req.url === '/jump') { res.writeHead(302, { location: other.url.href }); res.end(); return }
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end('<title>调试页面</title><main>本机调试</main><input id="field"><img src="' + other.url.href + '">')
  })
  const sessions = new BrowserSessions({ headless: true })
  const data = mkdtempSync(join(tmpdir(), 'devdesk-browser-web-'))
  const web = new WebAccessService(data)
  const actor = (id: string, access?: AbortSignal) => {
    const browser = sessions.tool(id, undefined, web, access)
    return async (args: BrowserInput) => {
      const result = await browser.execute('test', args, undefined, undefined, {} as never)
      const item = result.content[0]
      if (item.type !== 'text') throw new Error('No browser result')
      return JSON.parse(item.text)
    }
  }
  try {
    const access = new AbortController()
    const a = actor('a', access.signal)
    const b = actor('b')
    await expect(a({ action: 'open', url: local.url.href + '?token=PRIVATE' })).rejects.toMatchObject({ code: 'WEB_PRIVATE_DATA' })
    await expect(a({ action: 'open', url: 'http://2130706433/' })).rejects.toMatchObject({ code: 'WEB_NOT_PUBLIC' })
    expect((await a({ action: 'open', url: local.url.href })).title).toBe('调试页面')
    await expect(a({ action: 'open', url: other.url.href })).rejects.toThrow('隔离')
    await expect(a({ action: 'fill', selector: '#field', text: 'Bearer PRIVATE' })).rejects.toMatchObject({ code: 'WEB_PRIVATE_DATA' })
    await expect(a({ action: 'open', url: 'https://docs.example.org/' })).rejects.toThrow('隔离')
    const redirected = await a({ action: 'navigate', url: local.url.href + 'jump' })
    expect(redirected.result.status).toBe(403)
    expect(leaked).toBe(0)
    await a({ action: 'navigate', url: local.url.href })
    expect((await a({ action: 'handoff' })).requiresHuman).toBe(true)
    const handoff = sessions.handoff('a')!
    expect(handoff).toBeTruthy()
    await b({ action: 'open', url: local.url.href })
    access.abort()
    expect(sessions.handoff('a')).toBeUndefined()
    await expect(sessions.resume('a', handoff)).rejects.toMatchObject({ code: 'HANDOFF_CHANGED' })
    await expect(a({ action: 'open', url: local.url.href })).rejects.toThrow('授权已更新')
    expect((await b({ action: 'inspect' })).result.text).toContain('本机调试')
    const pending = b({ action: 'wait', selector: '#absent' })
    web.save({ revision: 0, mode: 'off', provider: 'none' })
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await expect(b({ action: 'tabs' })).rejects.toThrow('关闭联网')
    await expect(actor('new')({ action: 'open', url: local.url.href })).rejects.toThrow('关闭联网')
    web.save({ revision: 1, mode: 'auto', provider: 'none' })
    await expect(b({ action: 'tabs' })).rejects.toThrow('授权已更新')
    await expect.poll(async () => {
      try { return (await actor('b')({ action: 'tabs' })).tabs } catch { return undefined }
    }).toEqual([])
    expect((await actor('b')({ action: 'open', url: local.url.href })).result.status).toBe(200)
    expect(leaked).toBe(0)
  } finally {
    web.dispose()
    await sessions.shutdown()
    other.close()
    local.close()
    rmSync(data, { recursive: true, force: true })
  }
})
