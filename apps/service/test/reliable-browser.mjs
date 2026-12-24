// From the repository root, run node apps/service/test/reliable-browser.mjs.
// The same script exposes --serve and --steps for formal web verification.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { tsImport } from 'tsx/esm/api'

const service = resolve(import.meta.dirname, '..')
const root = resolve(service, '../..')
const web = join(root, 'apps/web')
const request = '请一次建立项目检查计划：A 类型检查，B 测试，C 构建依赖 B。检查失败时保留结果，不改文件。'
const click = selector => ({ kind: 'click', selector })
const text = (selector, value) => ({ kind: 'text', selector, value })
const approve = key => click('.check-step:has(strong:text-is("' + key + ' · ' + ({ A: '类型检查', B: '测试', C: '构建' })[key] + '")) button:text-is("允许本次")')
const exercise = [
  text('button.composer-workspace', '共享'),
  { kind: 'fill', selector: '.composer textarea', value: request },
  click('.composer-send[type=submit]'),
  text('.check-plan', '依赖：B'),
  click('.check-controls button:text-is("暂停")'),
  click('.check-controls button:text-is("继续")'),
  approve('A'), approve('B'),
  text('.check-step:has(strong:text-is("B · 测试"))', '失败'),
  text('.check-step:has(strong:text-is("C · 构建"))', '未执行'),
  click('.check-step button:text-is("重试 B")'),
  approve('B'), approve('C'),
  text('.check-plan', '全部通过'),
]
const steps = [
  { kind: 'goto', value: '/' },
  click('button[aria-label="在 PlainCheck 中新建会话"]'),
  ...exercise,
  { kind: 'goto', value: '/' },
  click('button:has-text("项目控制面板")'),
  click('.project-manager-item:has-text("GitCheck") button:text-is("打开")'),
  ...exercise,
]

// The counter stays outside the checked tree. Reject duplicate or out-of-order
// executions and make the first test attempt fail deterministically.
const counter = `
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
const file = join('..', basename(process.cwd()) + '.attempts')
const before = existsSync(file) ? readFileSync(file, 'utf8') : ''
const next = before + process.argv[2]
writeFileSync(file, next)
assert.ok('ABBC'.startsWith(next))
if (next === 'AB') process.exitCode = 17
`

async function createProject(dir, name) {
  const cwd = join(dir, name)
  await mkdir(cwd)
  await writeFile(join(cwd, 'package.json'), JSON.stringify({
    private: true, scripts: { typecheck: 'node count.mjs A', test: 'node count.mjs B', build: 'node count.mjs C' },
  }))
  await writeFile(join(cwd, 'count.mjs'), counter)
  if (name === 'GitCheck') {
    const git = (...args) => execFileSync('git', args, { cwd, env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' } })
    git('init', '-b', 'main')
    git('add', 'package.json', 'count.mjs')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'initial')
  }
  return cwd
}

async function serve() {
  const port = Number(process.env.PORT)
  assert.ok(port > 0 && port <= 65535)
  const dir = await mkdtemp(join(tmpdir(), 'devdesk-browser-'))
  const env = { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, TMPDIR: dir, AGENT_DEVDESK_DATA_DIR: join(dir, 'data'), AGENT_DEVDESK_PORT: '0' }
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: service, env, stdio: ['ignore', 'pipe', 'inherit'] })
  let app
  let stopping
  const close = () => stopping ??= (async () => {
    await app?.close()
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit')
      child.kill()
      await done
    }
    await rm(dir, { recursive: true, force: true })
  })()
  process.once('SIGTERM', close)
  process.once('SIGINT', close)
  try {
    let target
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{"ready":true,')) {
        target = JSON.parse(line).url
        break
      }
    }
    assert.ok(target, '临时服务未就绪')
    for (const name of ['PlainCheck', 'GitCheck']) {
      const path = await createProject(dir, name)
      const response = await fetch(target + '/api/projects', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, path }),
      })
      assert.ok(response.ok, '临时项目创建失败 ' + response.status)
    }
    const vite = createRequire(import.meta.url).resolve('vite', { paths: [web] })
    const { createServer } = await import(pathToFileURL(vite).href)
    app = await createServer({ root: web, cacheDir: join(dir, 'vite'), server: {
      host: '127.0.0.1', port, strictPort: true,
      proxy: { '/api': { target, configure(proxy) {
        proxy.on('proxyReq', (out, req) => {
          if (req.headers.origin === 'http://127.0.0.1:' + port) out.setHeader('origin', 'http://127.0.0.1:1420')
        })
      } } },
    } })
    await app.listen()
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit')
  } finally {
    await close()
  }
}

async function check() {
  const { preview } = await tsImport('../src/workspace/commands.ts', import.meta.url)
  const { runBrowser } = await tsImport('../src/verification/browser.ts', import.meta.url)
  const signal = AbortSignal.timeout(180_000)
  const live = await preview('node apps/service/test/reliable-browser.mjs --serve', root, signal, line => process.stderr.write(line))
  try {
    const artifactDir = await mkdtemp(join(tmpdir(), 'devdesk-check-browser-'))
    const report = await runBrowser({ url: live.url, steps, artifactDir }, signal, (_, message) => console.log(message))
    console.log(report.screenshot)
    assert.ok(report.success)
  } finally {
    await live.close()
  }
}

if (process.argv[2] === '--steps') console.log(JSON.stringify(steps))
else if (process.argv[2] === '--serve') await serve()
else await check()
