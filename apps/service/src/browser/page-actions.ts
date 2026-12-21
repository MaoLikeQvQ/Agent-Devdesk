import type { Locator, Page } from 'playwright'
import type { BrowserInput } from './input.js'

export class BrowserActionError extends Error {}

async function inspect(root: Locator, timeout: number) {
  return root.evaluate(container => {
    // 只采集可见文本节点。整页 innerText 或无障碍快照会夹带编辑框和下拉框中的内容。
    const privateFields = 'input,textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox],[role=searchbox],[role=combobox]'
    const visibility = { checkVisibilityCSS: true, checkOpacity: true }
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
    const lines: string[] = []
    let length = 0
    for (let node = walker.nextNode(); node && length < 12000; node = walker.nextNode()) {
      const parent = node.parentElement
      if (!parent || parent.closest(privateFields) || !parent.checkVisibility(visibility)) continue
      const line = node.textContent?.trim().slice(0, 12000 - length)
      if (line) {
        lines.push(line)
        length += line.length + 1
      }
    }

    const interactive = `${privateFields},button,a[href],summary,[tabindex],[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=switch],[role=slider],[role=separator]`
    const controls = []
    const elements = Array.from(container.querySelectorAll(interactive))
    if (container.matches(interactive)) elements.unshift(container)
    for (const element of elements) {
      if (!element.checkVisibility(visibility)) continue
      // 不向页面写入标记。优先定位唯一 ID，没有 ID 时使用相对最近唯一祖先的 CSS 路径。
      const path = []
      for (let current: Element | null = element; current; current = current.parentElement) {
        const id = current.id && '#' + CSS.escape(current.id)
        if (id && document.querySelectorAll(id).length === 1) {
          path.unshift(id)
          break
        }
        let index = 1
        for (let sibling = current.previousElementSibling; sibling; sibling = sibling.previousElementSibling) index++
        path.unshift(`${CSS.escape(current.localName)}:nth-child(${index})`)
      }
      const selector = path.join(' > ')
      if (selector.length > 2048) continue
      const editable = element.closest(privateFields)
      const caption = element instanceof HTMLElement && !editable && !element.querySelector(privateFields)
        ? element.innerText : ''
      const label = element.getAttribute('aria-label') || element.getAttribute('placeholder')
        || element.getAttribute('title') || caption
      controls.push({
        selector,
        tag: element.localName,
        type: element.getAttribute('type')?.slice(0, 50),
        role: element.getAttribute('role')?.slice(0, 50),
        label: label.trim().slice(0, 120),
        disabled: element.matches(':disabled,[aria-disabled=true]'),
      })
      if (controls.length >= 100) break
    }
    return {
      text: lines.join('\n'), controls,
      viewport: { width: innerWidth, height: innerHeight, scrollX, scrollY },
      truncated: length >= 12000 || controls.length >= 100,
    }
  }, undefined, { timeout })
}

function point(x?: number, y?: number) {
  if (x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0)
    throw new BrowserActionError('请提供完整的视口坐标')
  return { x, y }
}

function requiredText(input: BrowserInput) {
  if (input.text === undefined) throw new BrowserActionError('此操作需要 text')
  return input.text
}

async function positionMouse(page: Page, target: Locator | undefined, input: BrowserInput, timeout: number) {
  if (target) return target.hover({ timeout })
  const start = point(input.x, input.y)
  await page.mouse.move(start.x, start.y)
}

async function focusField(page: Page, target: Locator | undefined, input: BrowserInput, timeout: number) {
  if (target) return target.focus({ timeout })
  if (input.x !== undefined || input.y !== undefined) {
    const start = point(input.x, input.y)
    await page.mouse.click(start.x, start.y)
  }
}

export async function pageAction(page: Page, input: BrowserInput): Promise<unknown> {
  const timeout = Math.max(1, Math.min(15000, input.timeoutMs ?? 8000))
  const target = input.selector?.trim() ? page.locator(input.selector) : undefined
  const { action, x, y } = input
  switch (action) {
    case 'inspect': return inspect(target ?? page.locator('body'), timeout)
    case 'hover':
      await positionMouse(page, target, input, timeout)
      break
    case 'click':
    case 'dblclick': {
      if (target) await target[action]({ timeout })
      else {
        const start = point(x, y)
        await page.mouse[action](start.x, start.y)
      }
      break
    }
    case 'fill':
    case 'select':
    case 'check':
    case 'uncheck': {
      if (!target) throw new BrowserActionError('此操作需要 selector')
      if (action === 'fill') await target.fill(requiredText(input), { timeout })
      else if (action === 'select') await target.selectOption(requiredText(input), { timeout })
      else await target[action]({ timeout })
      break
    }
    case 'type': {
      const text = requiredText(input)
      await focusField(page, target, input, timeout)
      await page.keyboard.insertText(text)
      break
    }
    case 'press': {
      const key = input.key?.trim()
      if (!key) throw new BrowserActionError('请提供要按下的 key')
      if (/(?:Control(?:OrMeta)?|Meta)\+.*(?:[cvx]|Key[CVX]|Insert)$|Shift\+.*(?:Insert|Delete)$/i.test(key))
        throw new BrowserActionError('不支持操作系统剪贴板')
      await focusField(page, target, input, timeout)
      await page.keyboard.press(key)
      break
    }
    case 'scroll': {
      if (target || x !== undefined || y !== undefined) await positionMouse(page, target, input, timeout)
      await page.mouse.wheel(input.deltaX ?? 0, input.deltaY ?? (input.deltaX === undefined ? 500 : 0))
      break
    }
    case 'drag': {
      const end = point(input.toX, input.toY)
      await positionMouse(page, target, input, timeout)
      await page.mouse.down()
      try { await page.mouse.move(end.x, end.y, { steps: 12 }); }
      finally { await page.mouse.up(); }
      break
    }
    case 'wait':
      if (target) await target.waitFor({ state: 'visible', timeout })
      else await page.waitForTimeout(input.timeoutMs === undefined ? 500 : timeout)
      break
    default: throw new BrowserActionError('未知的浏览器页面操作')
  }
  return { action }
}
