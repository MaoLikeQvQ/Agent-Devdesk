import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { dedupe: ['react', 'react-dom'] },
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
