import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { BrowserSessions } from '../src/browser/sessions.js'
import type { BrowserInput } from '../src/browser/input.js'

async function fixture() {
  let verified = false
  let redirected = false
  const server = createServer((req, res) => {
    const signedIn = req.headers.cookie === 'session=demo'
    if (req.url === '/login') res.setHeader('Set-Cookie', 'session=demo; HttpOnly; Path=/')
    res.setHeader('Content-Type', 'text/html; charset=UTF-8')
    if (req.url === '/done') redirected = true
    if (req.url === '/verify') {
      res.end(`<title>人机验证</title><h1>请完成人机验证</h1><input name="captcha"><p>PRIVATE</p>
        <script>
          setInterval(async () => {
            if ((await fetch('/state')).status === 204) location.replace('/done')
          }, 80)
        </script>`)
      return
    }
    if (req.url === '/state') {
      res.writeHead(verified ? 204 : 200).end()
      return
    }
    res.end(`<title>ADE Test</title><main>${signedIn ? '已登录' : '未登录'}</main>
      <p>帮助文档里介绍了人机验证</p><input name="captcha" hidden>
      <button id="challenge" onclick="document.querySelector('[hidden]').hidden=false">验证</button>
      <input id="field"><a href="/login" id="login">模拟登录</a>
      <button id="popup" onclick="window.open('/second')">标签</button>
      <button id="ask" onclick="this.innerText=confirm('确认？')?'成功':'取消'">操作</button>
      <script>console.warn('token=PRIVATE');console.error('sample error')</script>`)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('missing test port')
  const sessions = new BrowserSessions({ headless: process.env.AGENT_DEVDESK_TEST_VISIBLE_BROWSER !== '1' })
  const url = 'http://127.0.0.1:' + addr.port + '/'
  function turn(id: string) {
    const browser = sessions.tool(id)
    return async (input: BrowserInput, signal?: AbortSignal) => {
      const result = await browser.execute('test', input, signal, undefined, {} as never)
      const first = result.content[0]
      if (first.type !== 'text') throw new Error('missing report')
      return { ...JSON.parse(first.text), image: result.content[1] }
    }
  }
  return { url, turn, sessions, async finishVerification() {
    verified = true
    await expect.poll(() => redirected, { timeout: 5000 }).toBe(true)
  }, async close() {
    await sessions.shutdown()
    server.closeAllConnections()
    server.close()
  } }
}

it('retains tabs and login across turns without sharing cookies, inputs or diagnostics with another conversation', async () => {
  const f = await fixture()
  try {
    const a = f.turn('a')
    const first = await a({ action: 'open', url: f.url + '?token=PRIVATE' })
    expect(first.url).toBe(f.url)
    expect(first.browser).toBeTruthy()
    await a({ action: 'fill', selector: '#field', text: 'PRIVATE' })
    expect(JSON.stringify(await a({ action: 'inspect' }))).not.toContain('PRIVATE')
    const log = await a({ action: 'console' })
    expect(log.result.join(' ')).toContain('sample error')
    expect(JSON.stringify(log)).not.toContain('PRIVATE')
    expect(JSON.stringify(await a({ action: 'network' }))).not.toContain('PRIVATE')
    await a({ action: 'click', selector: '#login' })
    const next = f.turn('a')
    const second = await next({ action: 'open', url: f.url })
    expect(second.tabId).not.toEqual(first.tabId)
    expect((await next({ action: 'inspect' })).result.text).toContain('已登录')
    await next({ action: 'switch', tabId: first.tabId })
    expect((await next({ action: 'tabs' })).tabs).toHaveLength(2)
    await next({ action: 'close_tab' })
    expect((await next({ action: 'tabs' })).active).toBe(second.tabId)
    expect((await next({ action: 'navigate', url: f.url + 'extra' })).url).toBe(f.url + 'extra')
    expect((await next({ action: 'back' })).url).toBe(f.url)
    expect((await next({ action: 'forward' })).url).toBe(f.url + 'extra')
    expect((await next({ action: 'reload' })).url).toBe(f.url + 'extra')
    await next({ action: 'resize', width: 640, height: 480 })
    expect((await next({ action: 'inspect' })).result.viewport.width).toBe(640)
    expect((await next({ action: 'screenshot' })).image.mimeType).toBe('image/jpeg')
    await next({ action: 'dialog', accept: true })
    await next({ action: 'click', selector: '#ask' })
    expect((await next({ action: 'inspect' })).result.text).toContain('成功')
    await next({ action: 'dialog', accept: true })
    await expect(next({ action: 'click', selector: '#unknown', timeoutMs: 200 })).rejects.toThrow('超时')
    await next({ action: 'click', selector: '#ask' })
    expect((await next({ action: 'inspect' })).result.text).toContain('取消')
    const b = f.turn('b')
    expect((await b({ action: 'tabs' })).tabs).toEqual([])
    await b({ action: 'open', url: f.url })
    expect((await b({ action: 'inspect' })).result.text).toContain('未登录')
    await b({ action: 'close' })
    expect((await next({ action: 'tabs' })).tabs).toHaveLength(1)
    await next({ action: 'close_tab' })
    expect((await next({ action: 'tabs' })).tabs).toEqual([])
  } finally { await f.close() }
})

it('rejects privileged URLs before launching and stops an in-flight operation on cancellation', async () => {
  const f = await fixture()
  try {
    const act = f.turn('main')
    for (const url of ['file:///etc/hosts', 'javascript:alert(1)', 'chrome://settings', 'http://user:pass@example.test/']) {
      await expect(act({ action: 'open', url })).rejects.toThrow('HTTP')
    }
    expect((await act({ action: 'tabs' })).tabs).toEqual([])
    await act({ action: 'open', url: f.url })
    await act({ action: 'click', selector: '#popup' })
    await expect.poll(async () => (await act({ action: 'tabs' })).tabs.length).toBe(2)
    const controller = new AbortController()
    const pending = act({ action: 'wait', selector: '#missing' }, controller.signal)
    setTimeout(() => controller.abort(), 100)
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await expect.poll(async () => (await act({ action: 'tabs' })).tabs.length).toBe(0)
    await f.sessions.shutdown()
    await expect(act({ action: 'open', url: f.url })).rejects.toThrow('关闭')
  } finally { await f.close() }
})

it('requires the current handoff confirmation even when the page has already redirected', async () => {
  const f = await fixture()
  try {
    const act = f.turn('main')
    const first = await act({ action: 'open', url: f.url + 'login' })
    const blocked = await act({ action: 'open', url: f.url + 'verify' })
    expect(blocked.requiresHuman).toBe(true)
    const id = f.sessions.handoff('main')!
    expect(id).toBeTruthy()
    expect(JSON.stringify(blocked)).not.toContain(id)
    expect(JSON.stringify(blocked)).not.toContain('PRIVATE')
    await expect(f.sessions.resume('main', id)).rejects.toMatchObject({ code: 'VERIFICATION_PENDING' })
    await expect(f.sessions.resume('other', id)).rejects.toMatchObject({ code: 'HANDOFF_CHANGED' })
    for (const action of ['inspect', 'screenshot', 'close', 'close_tab', 'tabs', 'click', 'console', 'network'] as const) {
      expect(await act({ action, tabId: first.tabId })).toEqual(blocked)
    }
    await f.finishVerification()
    const next = f.turn('main')
    expect(await next({ action: 'inspect' })).toEqual(blocked)
    await expect.poll(async () => {
      try { await f.sessions.resume('main', id); return true }
      catch (error) {
        if ((error as { code?: string }).code !== 'VERIFICATION_PENDING') throw error
        return false
      }
    }).toBe(true)
    expect(f.sessions.handoff('main')).toBeUndefined()
    const page = await next({ action: 'inspect' })
    expect(page.url).toBe(f.url + 'done')
    expect(page.result.text).toContain('已登录')
    expect((await next({ action: 'tabs' })).tabs).toHaveLength(2)
    expect((await next({ action: 'network' })).result).toEqual([])
    expect((await next({ action: 'handoff', tabId: first.tabId })).requiresHuman).toBe(true)
    await expect(f.sessions.resume('main', id)).rejects.toMatchObject({ code: 'HANDOFF_CHANGED' })
    await f.sessions.resume('main', f.sessions.handoff('main')!)
    expect((await next({ action: 'tabs' })).active).toBe(first.tabId)
    expect((await next({ action: 'click', selector: '#challenge' })).requiresHuman).toBe(true)
    await f.sessions.close('main')
    expect(f.sessions.handoffs()).toEqual({})
    expect((await next({ action: 'tabs' })).tabs).toEqual([])
  } finally { await f.close() }
})
