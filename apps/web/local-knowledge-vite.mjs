import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { createServer, searchForWorkspaceRoot } from 'vite'

// Loaded only by the disposable service preview. Do not merge vite.config.ts:
// its dev proxy and desktop ports must never be reachable from this preview.
export function createLocalWeb(cacheDir) {
  const root = fileURLToPath(new URL('.', import.meta.url))
  return createServer({
    root, cacheDir, configFile: false, envFile: false,
    plugins: [react(), tailwindcss()],
    resolve: { dedupe: ['react', 'react-dom'] },
    server: {
      host: '127.0.0.1', middlewareMode: true, hmr: false, ws: false, watch: null, cors: false,
      fs: { allow: [searchForWorkspaceRoot(root), cacheDir] },
    },
  })
}
