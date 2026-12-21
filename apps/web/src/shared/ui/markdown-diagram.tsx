import { Dialog, IconButton, ThemeContext } from '@radix-ui/themes'
import { Check, CodeXml, Copy, Download, Expand, Image, Minus, Plus, X } from 'lucide-react'
import { memo, useContext, useEffect, useRef, useState } from 'react'
import { diagramCopy as t } from './markdown-diagram-zh-CN'
import './markdown-diagram.css'

type Drawing = { url: string; width?: number } | { error: string }

// Mermaid 会在绘制期间创建临时 DOM，须在调用前拒绝资源加载和配置覆盖。
const external = /%%\s*\{|^\s*---\s*$|<\s*\/?[a-z!]|!\s*\[|\b(?:click|href|call)\s+|\b(?:img|image|iconURL)["']?\s*:|(?:https?|data|javascript|file):|@import|\burl\s*\(|\\[\da-f]{1,6}/im
let sequence = 0
let pending = Promise.resolve()
const recent = new Map<string, Promise<Drawing>>()

async function draw(source: string, dark: boolean): Promise<Drawing> {
  const { default: mermaid } = await import('mermaid')
  const theme = getComputedStyle(document.documentElement)
  const color = (key: string) => theme.getPropertyValue('--' + key).trim()
  mermaid.initialize({
    startOnLoad: false, securityLevel: 'strict', htmlLabels: false, suppressErrorRendering: true,
    theme: 'base',
    themeVariables: {
      darkMode: dark, background: color('paper'), primaryColor: color('info-wash'),
      primaryTextColor: color('info'), primaryBorderColor: color('line-strong'),
      lineColor: color('secondary'), fontFamily: color('font-sans') || 'system-ui, sans-serif',
    },
  })
  const { svg } = await mermaid.render('markdown-diagram-' + ++sequence, source)
  // 以静态图片展示，不把返回的 SVG 或事件绑定注入工作台 DOM。
  const width = Number(svg.match(/\bviewBox="[^ ]+ [^ ]+ ([\d.]+) /)?.[1]) || undefined
  return { url: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg), width }
}

function drawing(source: string, dark: boolean) {
  if (source.length > 50_000) return Promise.resolve<Drawing>({ error: t.large })
  if (external.test(source.replace(/<br\s*\/?>/gi, ''))) return Promise.resolve<Drawing>({ error: t.unsafe })
  const key = Number(dark) + source
  const hit = recent.get(key)
  if (hit) return hit
  // initialize 修改全局主题。串行绘制，流式正文切换到历史消息时复用同一次绘制。
  const result = pending.then(() => draw(source, dark)).catch(() => ({ error: t.invalid }))
  pending = result.then(() => undefined)
  if (recent.size >= 12) recent.delete(recent.keys().next().value!)
  recent.set(key, result)
  return result
}

function DiagramZoom({ url }: { url: string }) {
  const [scale, zoom] = useState(1)
  return <Dialog.Root onOpenChange={() => zoom(1)}>
    <Dialog.Trigger>
      <IconButton variant="ghost" size="1" title={t.expand} aria-label={t.expand}><Expand size={15} /></IconButton>
    </Dialog.Trigger>
    <Dialog.Content className="diagram-window" maxWidth="96vw" aria-describedby={undefined}>
      <div className="diagram-actions">
        <Dialog.Title size="2" mb="0">{t.name}</Dialog.Title>
        <IconButton variant="ghost" aria-label={t.zoomOut} disabled={scale <= 0.5}
          onClick={() => zoom(scale - 0.25)}><Minus size={16} /></IconButton>
        <button type="button" title={t.fit} aria-label={t.fit} onClick={() => zoom(1)}>{scale * 100}%</button>
        <IconButton variant="ghost" aria-label={t.zoomIn} disabled={scale >= 5}
          onClick={() => zoom(scale + 0.25)}><Plus size={16} /></IconButton>
        <Dialog.Close><IconButton variant="ghost" aria-label={t.close}><X size={17} /></IconButton></Dialog.Close>
      </div>
      <div className="diagram-pan" tabIndex={0} onPointerDown={event => {
        if (event.pointerType === 'mouse' && event.button === 0) event.currentTarget.setPointerCapture(event.pointerId)
      }} onPointerMove={event => {
        const node = event.currentTarget
        if (node.hasPointerCapture(event.pointerId)) node.scrollBy(-event.movementX, -event.movementY)
      }}>
        <img src={url} alt={t.name} draggable={false} style={{ width: scale * 100 + '%', height: scale * 100 + '%' }} />
      </div>
    </Dialog.Content>
  </Dialog.Root>
}

export const MarkdownDiagram = memo(function MarkdownDiagram({ source }: { source: string }) {
  const dark = useContext(ThemeContext)?.appearance === 'dark'
  const [result, setResult] = useState<Drawing>()
  const [showSource, toggle] = useState(false)
  const [feedback, setFeedback] = useState('')
  const container = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let current = true
    setResult(undefined)
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return
      observer.disconnect()
      void drawing(source, dark).then(value => { if (current) setResult(value) })
    }, { rootMargin: '400px' })
    observer.observe(container.current!)
    return () => { current = false; observer.disconnect() }
  }, [source, dark])
  useEffect(() => {
    if (!feedback) return
    const timer = window.setTimeout(() => setFeedback(''), 1800)
    return () => window.clearTimeout(timer)
  }, [feedback])
  const url = result && 'url' in result ? result.url : undefined
  const error = result && 'error' in result ? result.error : undefined
  const flip = showSource ? t.preview : t.source
  return <div className="markdown-diagram" ref={container}>
    <div className="diagram-actions">
      <span role="status">{feedback || error || (!result && t.rendering)}</span>
      {url && <IconButton variant="ghost" size="1" title={flip} aria-label={flip} onClick={() => toggle(!showSource)}>
        {showSource ? <Image size={15} /> : <CodeXml size={15} />}
      </IconButton>}
      <IconButton variant="ghost" size="1" title={t.copy} aria-label={t.copy} onClick={async () => {
        try { await navigator.clipboard.writeText(source); setFeedback(t.copied) }
        catch { toggle(true); setFeedback(t.failed) }
      }}>{feedback === t.copied ? <Check size={15} /> : <Copy size={15} />}</IconButton>
      {url && <>
        <IconButton variant="ghost" size="1" asChild>
          <a href={url} download="diagram.svg" title={t.download} aria-label={t.download}><Download size={15} /></a>
        </IconButton>
        <DiagramZoom url={url} />
      </>}
    </div>
    {showSource || error ? <pre><code>{source}</code></pre> :
      result && 'url' in result && <img src={result.url} alt={t.name} style={{ maxWidth: result.width }}
        onError={() => setResult({ error: t.invalid })} />}
  </div>
})
