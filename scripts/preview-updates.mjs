// Run the actual workbench against a private ephemeral service.
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const data = mkdtempSync(join(tmpdir(), 'devdesk-preview-'))
const node = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
  cwd: resolve('apps/service'), env: { ...process.env, AGENT_DEVDESK_PORT: '0', AGENT_DEVDESK_DATA_DIR: data,
    AGENT_DEVDESK_TOKEN: '', AGENT_DEVDESK_MANAGED: '1' }, stdio: ['pipe', 'pipe', 'inherit'],
})
let server
node.on('exit', async code => {
  await server?.close()
  rmSync(data, { force: true, recursive: true })
  process.exit(code ?? 1)
})
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => node.stdin.end())
try {
  for await (const line of createInterface({ input: node.stdout })) {
    if (!line.startsWith('{')) continue
    const { ready, port } = JSON.parse(line)
    if (!ready) continue
    const web = resolve('apps/web')
    const vite = await import(pathToFileURL(createRequire(join(web, 'package.json')).resolve('vite')))
    server = await vite.createServer({ root: web, server: { host: process.env.HOST || '127.0.0.1', port: Number(process.env.PORT || 5173), strictPort: true,
      proxy: { '/api': `http://127.0.0.1:${port}` } } })
    await server.listen()
    server.printUrls()
  }
} finally { node.stdin.end() }
