import { randomUUID } from 'node:crypto'
import { needsHuman } from './handoff.js'
import { AppError } from '../domain/domain.js'
import type { BrowserContext, Page } from 'playwright'
import { BrowserActionError, pageAction } from './page-actions.js'
import type { BrowserInput } from './input.js'

function address(value: string) {
  try {
    const url = new URL(value)
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url
  } catch { /* 不在错误消息中回显可能包含凭据的地址。 */ }
  throw new BrowserActionError('需要完整的 HTTP 或 HTTPS 网址，不能包含用户名和密码')
}

function publicUrl(value: string) {
  if (value === 'about:blank') return value
  try {
    const url = address(value)
    return url.origin + url.pathname.slice(0, 1024)
  } catch { return '受限页面' }
}

function record(log: string[], line: string) {
  log.push(line.slice(0, 400))
  if (log.length > 50) log.shift()
}

type Tab = {
  id: string
  page: Page
  console: string[]
  network: string[]
  dialog?: { accept: boolean; text?: string }
  handlingDialog?: boolean
  lastDialog?: string
}

export class BrowserTabs {
  private readonly tabs = new Map<string, Tab>()
  private active?: string
  private serial = 0
  private pause?: { id: string; tabId: string }

  get handoffId() { return this.pause?.id }

  private async pauseAt(tab: Tab) {
    this.pause = { id: randomUUID(), tabId: tab.id }
    this.active = tab.id
    for (const item of this.tabs.values()) item.dialog = undefined
    await tab.page.bringToFront().catch(() => {})
  }

  async resume(id: string) {
    const pause = this.pause
    if (!pause || pause.id !== id) throw new AppError(409, 'HANDOFF_CHANGED', '本次浏览器接管已结束')
    const tab = this.tabs.get(pause.tabId) ?? this.tabs.get(this.active ?? '')
    if (!tab) throw new AppError(409, 'BROWSER_CLOSED', '浏览器已关闭，请重新打开网页')
    if (await needsHuman(tab.page).catch(() => true)) {
      await tab.page.bringToFront().catch(() => {})
      throw new AppError(409, 'VERIFICATION_PENDING', '仍检测到验证页面，请在独立窗口完成验证并进入目标页面后再继续')
    }
    if (this.pause !== pause || tab.page.isClosed()) throw new AppError(409, 'HANDOFF_CHANGED', '浏览器状态已变化，请重新确认')
    // 不让恢复后的诊断工具回读用户接管期间的活动。
    for (const item of this.tabs.values()) {
      item.console = []
      item.network = []
      item.lastDialog = undefined
    }
    this.active = tab.id
    this.pause = undefined
  }

  constructor(readonly context: BrowserContext, private readonly name: string) {
    context.setDefaultTimeout(8000)
    context.setDefaultNavigationTimeout(15000)
    context.on('page', page => this.track(page))
    for (const page of context.pages()) this.track(page)
  }

  private track(page: Page) {
    const tab: Tab = { id: String(++this.serial), page, console: [], network: [] }
    this.tabs.set(tab.id, tab)
    this.active = tab.id
    page.once('close', () => {
      this.tabs.delete(tab.id)
      if (this.active === tab.id) this.active = [...this.tabs.keys()].at(-1)
    })
    page.on('dialog', dialog => {
      const choice = tab.handlingDialog ? tab.dialog : undefined
      tab.dialog = undefined
      tab.lastDialog = dialog.type() + (choice?.accept ? ' 已确认' : ' 已取消')
      void (choice?.accept ? dialog.accept(choice.text) : dialog.dismiss()).catch(() => {})
    })
    // 仅保留请求元数据，不收集请求头、查询参数、请求体和响应体。
    page.on('response', response => {
      record(tab.network, response.request().method() + ' ' + response.status() + ' ' + publicUrl(response.url()))
    })
    page.on('requestfailed', request => record(tab.network, '失败 ' + request.method() + ' ' + publicUrl(request.url())))
    page.on('console', message => {
      if (!['error', 'warning', 'warn'].includes(message.type())) return
      const text = message.text().slice(0, 400)
      const sensitive = /cookie|authorization|bearer|password|secret|token|api[_-]?key|密码|验证码/i.test(text)
      record(tab.console, message.type() + ' ' + (sensitive ? '[已隐藏]' : text.replace(/https?:\/\/[^\s]+/g, publicUrl)))
    })
    page.on('pageerror', error => record(tab.console, '页面异常 ' + error.name))
  }

  private async describe(tab: Tab) {
    const url = publicUrl(tab.page.url())
    const title = url === '受限页面' ? undefined : await tab.page.title().catch(() => '')
    return { tabId: tab.id, url, title: title?.slice(0, 200) }
  }

  async run(input: BrowserInput, first: boolean) {
    if (this.pause) return
    const target = this.tabs.get(input.tabId ?? this.active ?? '')
    if (input.action === 'handoff') {
      if (!target) throw new BrowserActionError('请选择要交给用户的标签页')
      return this.pauseAt(target)
    }
    // 动作前检查延迟显示的验证，动作后检查跳转、弹窗和失败的等待。
    const check = async () => {
      const active = this.tabs.get(this.active ?? '')
      for (const tab of new Set([active, target])) {
        if (tab && await needsHuman(tab.page)) {
          await this.pauseAt(tab)
          return true
        }
      }
      return false
    }
    if (await check()) return
    let result
    try {
      result = await this.perform(input, first)
    } catch (error) {
      if (await check()) return
      throw error
    }
    if (!await check()) return result
  }

  private async perform(input: BrowserInput, first: boolean) {
    const { action, tabId } = input
    if (action === 'tabs') {
      const tabs = await Promise.all([...this.tabs.values()].map(tab => this.describe(tab)))
      return { data: { active: this.active, tabs } }
    }
    if (action === 'switch' && !tabId) throw new BrowserActionError('请用 tabs 获取要切换的 tabId')
    if (action === 'open' && (!first || !this.active)) {
      const page = await this.context.newPage()
      // 防止站点同时弹出新窗口时将导航发送到错误的标签。
      this.active = [...this.tabs.values()].find(item => item.page === page)?.id
    }
    const id = action === 'open' ? this.active : tabId ?? this.active
    const tab = id && this.tabs.get(id)
    if (!tab || tab.page.isClosed()) throw new BrowserActionError('标签页已关闭或不存在，请使用 tabs 查看当前标签')
    const { page } = tab
    if (action === 'close_tab') {
      if (this.tabs.size === 1) await this.context.close()
      else await page.close()
      return { data: { closedTab: id, active: this.active } }
    }
    if (tabId || action === 'open') {
      await page.bringToFront()
      this.active = id
    }
    if (!['open', 'navigate', 'switch', 'back', 'forward'].includes(action)) address(page.url())

    if (action === 'dialog') {
      if (input.accept === undefined) throw new BrowserActionError('请指定 accept')
      tab.dialog = { accept: input.accept, text: input.text }
      return { data: { tabId: tab.id, result: '已设置下一次操作的网页弹窗处理方式' } }
    }
    // 手动操作、失败后的其他调用均不能继承上次的弹窗确认。
    tab.handlingDialog = true
    try {
      return await this.operate(tab, input)
    } finally {
      tab.dialog = undefined
      tab.handlingDialog = false
    }
  }

  private async operate(tab: Tab, input: BrowserInput) {
    const { page, id } = tab
    const { action } = input
    let result: unknown
    let image: Buffer | undefined
    switch (action) {
      case 'switch': break
      case 'open':
      case 'navigate': {
        const response = await page.goto(address(input.url ?? '').href, { waitUntil: 'domcontentloaded' })
        result = { status: response?.status() }
        break
      }
      case 'back': await page.goBack({ waitUntil: 'domcontentloaded' }); break
      case 'forward': await page.goForward({ waitUntil: 'domcontentloaded' }); break
      case 'reload': await page.reload({ waitUntil: 'domcontentloaded' }); break
      case 'resize': {
        if (!input.width || !input.height) throw new BrowserActionError('请指定视口的 width 和 height')
        await page.setViewportSize({ width: input.width, height: input.height })
        break
      }
      case 'console': result = tab.console; break
      case 'network': result = tab.network; break
      case 'screenshot':
        image = await page.screenshot({
          type: 'jpeg', quality: 78, scale: 'css',
          mask: page.frames().map(frame => frame.locator('input[type=password], input[autocomplete=one-time-code], input[autocomplete^=cc-]')),
        })
        break
      default: result = await pageAction(page, input)
    }
    const dialog = tab.lastDialog
    tab.lastDialog = undefined
    const info = page.isClosed() ? { closedTab: id } : await this.describe(tab)
    return { data: { ...info, active: this.active, browser: this.name, dialog, result }, image }
  }
}

export function validateAddress(input: BrowserInput) {
  if (input.action === 'open' || input.action === 'navigate') return address(input.url ?? '')
}
