// Run after building the Web app. All requests stay inside the browser fixture.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const dist = resolve(process.argv[2] ?? resolve(import.meta.dirname, '../../web/dist'))
const origin = 'http://127.0.0.1:1420'
const snapshot = {
  projects: [{ id: 'project', path: '/demo', name: '启动验收项目' }],
  sessions: [], tasks: [], skills: [], roles: [], connections: [], model: {},
}
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const browser = await chromium.launch(existsSync(chrome) ? { executablePath: chrome } : {})

async function scenario(kind) {
  const page = await browser.newPage()
  const stopped = kind === 'stopped-project' || kind === 'open-stopped-project'
  page.setDefaultTimeout(8_000)
  const errors = []
  const calls = []
  let release
  const paused = new Promise(resolve => { release = resolve })
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname
    if (!path.startsWith('/api/')) {
      const file = path === '/' ? '/index.html' : path
      return route.fulfill({ path: resolve(dist, '.' + file) })
    }
    calls.push(path)
    if (path === '/api/snapshot') {
      if (stopped) return route.fulfill({ json: snapshot })
      if (calls.length === 1) {
        if (kind === 'broken') return route.fulfill({ json: { projects: [] } })
        await paused
        return route.fulfill({ json: { ...snapshot, projects: [] } })
      }
      return route.fulfill({ json: snapshot })
    }
    if (stopped && path === '/api/v2/projects') {
      // The project stops after the initial list loads, before the next polling interval.
      const first = calls.indexOf(path) === calls.length - 1
      return route.fulfill({ json: [{ id: 'engine', path: '/demo', status: first ? 'running' : 'stopped',
        runtimeId: first ? 'previous' : undefined }] })
    }
    if (path === '/api/events') return route.fulfill({ status: 204 })
    return route.fulfill({ json: [] })
  })
  if (kind === 'bridge') {
    await page.addInitScript(() => {
      window.isTauri = true
      window.__TAURI_INTERNALS__ = {
        metadata: { currentWindow: { label: 'main' } },
        invoke: async () => { throw '本地服务已退出' },
      }
    })
  }
  try {
    await page.goto(origin, { waitUntil: 'domcontentloaded' })
    const empty = page.getByText('尚未登记项目', { exact: true })
    const retry = page.getByRole('button', { name: '重新连接', exact: true })
    if (stopped) {
      await page.getByText('启动验收项目', { exact: true }).first().hover()
      const write = page.waitForRequest(request => request.method() === 'POST')
      if (kind === 'open-stopped-project') {
        await page.getByRole('button', { name: '启动验收项目 的项目操作', exact: true }).click()
        await page.getByRole('menuitem', { name: '打开项目', exact: true }).click()
      } else {
        await page.getByRole('button', { name: '在 启动验收项目 中新建会话', exact: true }).click()
      }
      assert.equal(new URL((await write).url()).pathname, '/api/projects/project/sessions')
      assert(!calls.includes('/api/projects/project/engine'))
    } else if (kind === 'bridge') {
      await page.getByText(/本地服务已退出.*重新打开应用/).waitFor()
      assert.equal(await retry.count(), 0)
      assert.equal(await empty.count(), 0)
      assert.deepEqual(calls, [])
    } else {
      if (kind !== 'broken') {
        await page.getByText('正在加载首页数据', { exact: true }).waitFor()
        assert.equal(await empty.count(), 0)
        assert(await page.getByRole('button', { name: '新建会话', exact: true }).isDisabled())
      }
      if (kind === 'empty') {
        release()
        await empty.waitFor()
      } else {
        await retry.waitFor({ timeout: 20_000 })
        if (kind === 'timeout') await page.getByText(/首页数据加载超时/).waitFor()
        assert.equal(await empty.count(), 0)
        assert.deepEqual(calls, ['/api/snapshot'])
        await retry.click()
        await page.getByText('启动验收项目', { exact: true }).first().waitFor()
        release()
        assert.deepEqual(calls.slice(0, 2), ['/api/snapshot', '/api/snapshot'])
        assert.equal(await empty.count(), 0)
      }
    }
    assert.deepEqual(errors, [])
    console.log('PASS', kind)
  } catch (error) {
    console.error(kind, errors, calls, await page.locator('body').innerText())
    throw error
  } finally {
    release()
    await page.close()
  }
}

try {
  for (const kind of ['bridge', 'empty', 'broken', 'timeout', 'stopped-project', 'open-stopped-project']) await scenario(kind)
} finally {
  await browser.close()
}
