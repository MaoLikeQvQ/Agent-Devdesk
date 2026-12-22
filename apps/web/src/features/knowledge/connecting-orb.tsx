import { useEffect, useRef } from 'react'

/**
 * 参考 ThinkingOrbs 的 3D 球面点阵 Connecting 网络组件，
 * 支持巨幅高密度知识网络展示，自动适配浅/深色主题并尊重减少动态效果设置。
 */
export function ConnectingOrb({ size = 320, active = true }: { size?: number; active?: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    canvas.width = size * dpr
    canvas.height = size * dpr
    ctx.scale(dpr, dpr)

    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    let primary = ''
    let warm = ''
    let secondary = ''
    const count = size >= 240 ? 108 : size >= 80 ? 54 : 28
    const golden = Math.PI * (3 - Math.sqrt(5))
    const points = Array.from({ length: count }, (_, i) => {
      const y = 1 - (i / (count - 1)) * 2
      const radius = Math.sqrt(Math.max(0, 1 - y * y))
      const theta = golden * i
      return {
        x: Math.cos(theta) * radius,
        y,
        z: Math.sin(theta) * radius,
        phase: (i * 0.37) % (Math.PI * 2),
        accent: i % 5 === 0,
      }
    })

    let raf = 0
    const start = performance.now()

    function render(now: number) {
      if (!ctx) return
      const elapsed = motion.matches || !active ? 0.8 : (now - start) / 1000
      const rotY = elapsed * 0.28
      const rotX = Math.sin(elapsed * 0.22) * 0.24
      const cosY = Math.cos(rotY), sinY = Math.sin(rotY)
      const cosX = Math.cos(rotX), sinX = Math.sin(rotX)

      ctx.clearRect(0, 0, size, size)
      const cx = size / 2
      const cy = size / 2
      const r = size * 0.42

      const projected = points.map((p) => {
        const x1 = p.x * cosY - p.z * sinY
        const z1 = p.x * sinY + p.z * cosY
        const y2 = p.y * cosX - z1 * sinX
        const z2 = p.y * sinX + z1 * cosX
        const pulse = 1 + Math.sin(elapsed * 1.45 + p.phase) * 0.035
        const depth = (z2 + 1.35) / 2.35
        return {
          sx: cx + x1 * r * pulse,
          sy: cy + y2 * r * pulse,
          z: z2,
          depth,
          accent: p.accent,
        }
      })

      // 绘制 3D 球面近邻 Connecting 神经网络连线
      const maxDist = size * (size >= 240 ? 0.21 : 0.28)
      ctx.lineWidth = size >= 240 ? 0.95 : 0.75
      for (let i = 0; i < projected.length; i++) {
        const a = projected[i]
        if (a.z < -0.35) continue
        for (let j = i + 1; j < projected.length; j++) {
          const b = projected[j]
          if (b.z < -0.35) continue
          const dist = Math.hypot(a.sx - b.sx, a.sy - b.sy)
          if (dist < maxDist) {
            const strength = 1 - dist / maxDist
            const alpha = strength * (size >= 240 ? 0.26 : 0.28) * Math.min(a.depth, b.depth)
            ctx.strokeStyle = (a.accent && b.accent) ? warm : primary
            ctx.globalAlpha = alpha
            ctx.beginPath()
            ctx.moveTo(a.sx, a.sy)
            ctx.lineTo(b.sx, b.sy)
            ctx.stroke()
          }
        }
      }

      // 按深度由远及近绘制 3D 粒子节点
      projected.sort((a, b) => a.z - b.z)
      for (const p of projected) {
        const baseR = size >= 240 ? 2.4 : size >= 80 ? 1.7 : 1.15
        const dotR = baseR * (0.48 + p.depth * 0.78)
        const color = p.accent && p.z > 0.2 ? warm : p.z > 0.12 ? primary : secondary

        if (size >= 240 && p.z > 0.45) {
          ctx.fillStyle = color
          ctx.globalAlpha = 0.11 * p.depth
          ctx.beginPath()
          ctx.arc(p.sx, p.sy, dotR * 2.5, 0, Math.PI * 2)
          ctx.fill()
        }

        ctx.fillStyle = color
        ctx.globalAlpha = 0.14 + p.depth * 0.76
        ctx.beginPath()
        ctx.arc(p.sx, p.sy, dotR, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.globalAlpha = 1

      if (!motion.matches && active) raf = requestAnimationFrame(render)
    }

    const repaint = () => {
      const style = getComputedStyle(canvas)
      primary = style.getPropertyValue('--running').trim()
      warm = style.getPropertyValue('--attention').trim()
      secondary = style.getPropertyValue('--ink').trim()
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(render)
    }
    const theme = new MutationObserver(repaint)
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    motion.addEventListener('change', repaint)
    repaint()
    return () => {
      theme.disconnect()
      motion.removeEventListener('change', repaint)
      cancelAnimationFrame(raf)
    }
  }, [size, active])

  return <canvas ref={canvasRef} className="connecting-orb" width={size} height={size} aria-hidden="true" />
}
