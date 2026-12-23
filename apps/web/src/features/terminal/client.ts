import type {
  TerminalControl, TerminalHandle, TerminalOpen, TerminalOutput, TerminalScope, TerminalSize,
} from '@agent-devdesk/contracts'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal, type ITheme } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { ApiError, json } from '../../shared/api/client'
import { terminalCopy as t } from './zh-CN'

const path = '/api/terminal/'
const size = { cols: 100, rows: 28 }
const describe = (error: unknown) => error instanceof Error ? error.message : t.failed

function theme(): ITheme {
  const css = getComputedStyle(document.documentElement)
  const color = (name: string) => css.getPropertyValue('--' + name).trim()
  return {
    background: color('well-inset'), foreground: color('code-fg'), cursor: color('ink'),
    cursorAccent: color('paper'), selectionBackground: color('code-selection'),
    black: color('code-var'), brightBlack: color('code-meta'), white: color('code-fg'), brightWhite: color('ink'),
    red: color('risk'), brightRed: color('risk'), green: color('success'), brightGreen: color('success'),
    yellow: color('attention'), brightYellow: color('code-number'), blue: color('info'), brightBlue: color('running'),
    magenta: color('aux'), brightMagenta: color('code-keyword'), cyan: color('code-atom'), brightCyan: color('code-string'),
  }
}

function post<T>(action: string, body: object, signal: AbortSignal, keepalive = false) {
  return json<T>(path + action, { method: 'POST', body: JSON.stringify(body), signal, keepalive, redirect: 'error' })
}

async function release(scope: TerminalScope, id: string) {
  await post('close', { scope, id }, AbortSignal.timeout(5000), true)
}

// This module (including the emulator) is loaded only after a user chooses a
// profile and a directory. HTTP reads reuse the desktop's authenticated client.
export async function launchTerminal(
  input: Omit<TerminalOpen, 'size'>, signal: AbortSignal, update: () => void,
) {
  const handle = await post<TerminalHandle>('open', { ...input, size }, AbortSignal.any([signal, AbortSignal.timeout(18000)]))
  try {
    signal.throwIfAborted()
    return new TerminalClient(input.scope, handle, update)
  } catch (error) {
    await release(input.scope, handle.id)
    throw error
  }
}

export class TerminalClient {
  private readonly terminal = new Terminal({
    ...size, cursorStyle: 'bar', fontSize: 13, lineHeight: 1.18, scrollback: 4000,
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || 'monospace',
    minimumContrastRatio: 4.5, theme: theme(), logLevel: 'off',
  })
  private readonly fit = new FitAddon()
  private readonly controller = new AbortController()
  private running = false
  private mounted = false
  private wake?: () => void
  private sending = false
  private queue = ''
  private resize?: TerminalSize
  private sequence = 0
  private closing?: Promise<void>
  private disposed = false
  error?: string
  exit?: TerminalOutput['exit']

  constructor(
    private readonly scope: TerminalScope,
    readonly handle: TerminalHandle,
    private readonly update: () => void,
  ) {
    this.terminal.loadAddon(this.fit)
    // Disable OSC links and clipboard commands. No terminal payload opens URLs
    // or accesses the host clipboard; the user can still manually copy text.
    this.terminal.parser.registerOscHandler(8, () => true)
    this.terminal.parser.registerOscHandler(52, () => true)
    this.terminal.onData(data => this.input(data))
    this.terminal.onResize(({ cols, rows }) => { this.resize = { cols, rows }; void this.flush() })
    this.terminal.onSelectionChange(this.update)
  }

  get ended() { return this.controller.signal.aborted }
  selection() { return this.terminal.getSelection() }
  focus() { this.terminal.focus() }

  attach(host: HTMLElement) {
    const term = this.terminal
    this.mounted = true
    this.wake?.()
    if (!term.element) term.open(host)
    else host.append(term.element)
    term.textarea?.setAttribute('aria-label', t.terminal)
    const refreshTheme = () => { term.options.theme = theme() }
    const resize = () => {
      if (!host.isConnected || !host.clientWidth || !host.clientHeight) return
      const next = this.fit.proposeDimensions()
      if (next) term.resize(Math.max(2, Math.min(next.cols, 500)), Math.max(1, Math.min(next.rows, 240)))
    }
    const observer = new ResizeObserver(resize)
    const appearance = new MutationObserver(refreshTheme)
    appearance.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    observer.observe(host)
    refreshTheme()
    resize()
    term.refresh(0, term.rows - 1)
    term.focus()
    if (!this.running) {
      this.running = true
      void this.read()
    }
    return () => {
      this.mounted = false
      observer.disconnect()
      appearance.disconnect()
      term.element?.remove()
    }
  }

  input(data: string) {
    if (this.ended) return
    if (this.queue.length + data.length > 256 * 1024) {
      this.error = t.inputOverflow
      this.update()
      return
    }
    if (this.error) { this.error = undefined; this.update() }
    this.queue += data
    void this.flush()
  }

  private send<T>(action: string, body: object) {
    return post<T>(action, { scope: this.scope, id: this.handle.id, ...body },
      AbortSignal.any([this.controller.signal, AbortSignal.timeout(20_000)]))
  }

  // Sequential, non-retried writes keep paste, interrupts and resize events
  // ordered without ever replaying a command on an ambiguous network failure.
  private async flush() {
    if (this.sending || this.ended) return
    this.sending = true
    try {
      while (!this.ended && (this.queue.length || this.resize)) {
        const end = /[\uD800-\uDBFF]/.test(this.queue.charAt(32_767)) ? 32_767 : 32_768
        const data = this.queue.slice(0, end)
        const action: TerminalControl = { sequence: ++this.sequence, data: data || undefined, size: this.resize }
        this.queue = this.queue.slice(end)
        this.resize = undefined
        await this.send('control', action)
      }
    } catch (error) {
      // A resize may race natural process exit. Let read() drain the last frame.
      if (!(error instanceof ApiError && error.code === 'TERMINAL_CLOSED')) this.fail(error)
    } finally { this.sending = false }
  }

  private async read() {
    let cursor = 0
    try {
      while (!this.ended) {
        const result = await this.send<TerminalOutput>('read', { cursor, background: !this.mounted })
        if (this.ended) return
        if (result.output) await new Promise<void>(resolve => this.terminal.write(result.output, resolve))
        cursor = result.cursor
        if (result.exit) {
          this.exit = result.exit
          this.disconnect()
          break
        }
        // Inactive tabs must not each hold a browser HTTP connection open.
        if (!this.mounted && !this.ended && !result.output) await new Promise<void>(resolve => {
          const timer = window.setTimeout(() => this.wake?.(), 1500)
          this.wake = () => { clearTimeout(timer); this.wake = undefined; resolve() }
        })
      }
    } catch (error) { this.fail(error) }
  }

  private fail(error: unknown) {
    if (this.ended) return
    this.error = describe(error)
    this.disconnect()
  }

  private disconnect() {
    this.controller.abort()
    this.terminal.options.disableStdin = true
    this.update()
    void this.stop().catch(() => {
      if (!this.disposed) { this.error = t.closeFailed; this.update() }
    })
  }

  stop() {
    this.controller.abort()
    this.wake?.()
    return this.closing ??= release(this.scope, this.handle.id).catch(error => {
      this.closing = undefined
      throw error
    })
  }

  dispose() {
    this.disposed = true
    void this.stop().catch(() => { /* the server's heartbeat reaps disconnected windows */ })
    this.terminal.dispose()
  }
}
