import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

function manualChunks(id: string) {
  if (id.includes('/src/engine/') || id.includes('/packages/contracts/src/') || id.endsWith('zh-CN.ts')) return 'workspace'
  // 两个工作台都按需打开知识库管理页。让图谱和详情跟随异步入口，避免与 runtime 互相引用。
  if (/\/src\/features\/runtime\/knowledge\/(?:index|detail|lifecycle)\.tsx?$/.test(id)) return
  if (id.includes('/src/features/runtime/') && /\.tsx?$/.test(id)) return 'runtime'
  const path = id.split('/node_modules/').pop()
  if (!path || path === id) return
  if (path.startsWith('@radix-ui/themes/')) return 'themes'
  if (/^(react|react-dom|scheduler|zustand|@tanstack|@tauri-apps|zod)\//.test(path)) return 'platform'
  if (/^(react-markdown|remark-gfm)\//.test(path)) return 'markdown'
  if (path.startsWith('katex/')) return 'math'
  if (/^@codemirror\/(state|view)\//.test(path)) return 'codemirror'
  if (/^(d3-|dompurify|marked|roughjs|dagre-d3-es|lodash-es|es-toolkit|khroma|stylis)/.test(path)) return 'diagram-vendor'
  if (path === '@shikijs/langs/dist/cpp-macro.mjs') return 'cpp-macro'
  if (path.startsWith('@mermaid-js/parser/')) return 'diagram-parser'
}

// 三份按需加载的预编译语法各含一个超过 500 kB 的上游模块。
// Vite 只接受统一上限，逐块检查保留其他脚本原有的 500 kB 告警。
const grammarLimits = new Map([['cpp', 510], ['emacs-lisp', 810], ['diagram-parser', 700]])
const chunkBudget: Plugin = {
  name: 'devdesk-chunk-budget',
  writeBundle(_, bundle) {
    const encoder = new TextEncoder()
    for (const chunk of Object.values(bundle)) {
      if (chunk.type !== 'chunk') continue
      const limit = grammarLimits.get(chunk.name) ?? 500
      const size = encoder.encode(chunk.code).byteLength / 1000
      if (size > limit) this.warn(`${chunk.fileName} 为 ${size.toFixed(2)} kB，超过 ${limit} kB`)
    }
  },
}

export default defineConfig({
  plugins: [react(), tailwindcss(), chunkBudget],
  resolve: { dedupe: ['react', 'react-dom'] },
  build: {
    chunkSizeWarningLimit: Math.max(...grammarLimits.values()),
    // 只归组显式匹配的模块，避免把动画的拖拽、布局等动态依赖提前载入首屏。
    rollupOptions: { output: { manualChunks, onlyExplicitManualChunks: true } },
  },
  clearScreen: false,
  server: {
    host: '127.0.0.1',
    port: 1420,
    strictPort: true,
    // A persistent desktop WebView must revalidate optimized dependencies after dev restarts.
    headers: { 'Cache-Control': 'no-cache' },
    proxy: { '/api': 'http://127.0.0.1:4311' },
  },
})
