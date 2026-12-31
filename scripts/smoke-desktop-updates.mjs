// Real, opt-in macOS upgrade. Never accepts a caller-provided installation, URL or key.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { config, desktop, root } from './desktop-version.mjs'
import { signArchive } from './update-release.mjs'

assert.equal(process.platform, 'darwin')
assert.equal(process.arch, 'arm64')
assert.notEqual(config.version, '0.0.1')
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'devdesk-upgrade-')))
const appName = 'Agent-Devdesk.app'
const source = resolve(desktop, process.env.CARGO_TARGET_DIR ?? 'target', 'release/bundle/macos', appName)
const low = join(dir, 'installed', appName)
const high = join(dir, 'signed', appName)
const exe = 'Contents/MacOS/agent-devdesk'
const key = join(dir, 'test.key')
const archive = `Agent-Devdesk_${config.version}_aarch64.app.tar.gz`
const output = join(dir, archive)
const pidFile = join(dir, 'data/service.pid')
const safeEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => ['HOME','PATH','USER','TMPDIR','LANG','CARGO_HOME','CARGO_TARGET_DIR','CARGO_PROFILE_RELEASE_STRIP','RUSTUP_HOME','SDKROOT','DEVELOPER_DIR'].includes(k)))
const alive = pid => { try { process.kill(pid, 0); return true } catch (e) { return e.code !== 'ESRCH' } }
const run = (cmd, args, env = safeEnv) => execFileSync(cmd, args, { env, cwd: desktop, stdio: 'inherit', timeout: 1800000 })
function version(app) {
  return execFileSync('/usr/bin/plutil', ['-extract','CFBundleShortVersionString','raw',join(app,'Contents/Info.plist')], { encoding:'utf8' }).trim()
}
const pids = new Set()
let downloads = 0, signature, endpoint
const server = createServer((req,res) => {
  if (req.url === '/releases/latest/download/latest.json') {
    res.setHeader('Content-Type','application/json')
    res.end(JSON.stringify({version:config.version, notes:'验证更新 <b>纯文本</b>', pub_date:new Date().toISOString(), platforms:{'darwin-aarch64':{
      url:`${endpoint}/download/v${config.version}/${archive}`, signature,
    }}}))
  } else if (req.url === `/releases/download/v${config.version}/${archive}`) {
    if (++downloads === 1) return res.end('corrupt test bytes')
    res.setHeader('Content-Length',statSync(output).size)
    createReadStream(output).pipe(res)
  } else { res.statusCode = 404; res.end() }
})

function build(app, v, publicKey) {
  const target = 'aarch64-apple-darwin'
  // Use real version-specific Tauri contexts and binaries, sharing the verified
  // runtime/web resources from build:desktop. Keep fixture binaries out of release/.
  run('cargo', ['build','--release','--locked','--target',target,'--features','custom-protocol,update-fixture'], {
    ...safeEnv, DEVDESK_FIXTURE_ROOT:dir, DEVDESK_FIXTURE_PUBLIC_KEY:publicKey, DEVDESK_FIXTURE_RELEASES:endpoint,
    TAURI_CONFIG:JSON.stringify({version:v, plugins:{updater:{pubkey:publicKey,dangerousInsecureTransportProtocol:true}}}),
  })
  run('/usr/bin/ditto', [source,app])
  assert.equal(realpathSync(app),app)
  const binary = resolve(desktop, safeEnv.CARGO_TARGET_DIR ?? 'target', target, 'release/agent-devdesk')
  rmSync(join(app,exe))
  run('/bin/cp',[binary,join(app,exe)])
  for (const field of ['CFBundleShortVersionString','CFBundleVersion']) {
    run('/usr/bin/plutil',['-replace',field,'-string',v,join(app,'Contents/Info.plist')])
  }
  run('/usr/bin/codesign',['--force','--sign','-',app])
  assert.equal(version(app),v)
}

async function observe() {
  const child = spawn(join(low,exe), [], {cwd:dir, env:{PATH:safeEnv.PATH, HOME:join(dir,'home'), TMPDIR:dir,
    AGENT_DEVDESK_DATA_DIR:join(dir,'data')}, stdio:['ignore','ignore','inherit']})
  pids.add(child.pid)
  let previous, old, upgraded, retryRevision, rejected = false, busy = false, progress = false
  for (let i = 0; i < 2400; ++i) {
    await wait(250)
    const status = join(dir,'status.json')
    if (!existsSync(status)) {
      assert.equal(child.exitCode,null,'fixture exited before ready')
      if (i > 160) throw Error('fixture did not start')
      continue
    }
    const {pid, connected, step, update:u} = JSON.parse(readFileSync(status,'utf8'))
    const service = existsSync(pidFile) ? Number(readFileSync(pidFile,'utf8')) : null
    assert.ok(connected, 'managed service connection failed')
    pids.add(pid)
    if (service) pids.add(service)
    const label = [u.current,step,u.phase,u.error].join(' ')
    if (label !== previous) { console.log(label,'APP PID',pid,'服务 PID',service); previous = label }
    assert.ok(!step.startsWith('failed-'), label)
    if (u.phase === 'downloading' && u.downloaded > 0) progress = true
    if (u.current === '0.0.1') {
      if (service) old ??= service
      if (step === 'signature-rejected' || step === 'busy-rejected') {
        assert.equal(version(low),'0.0.1'); assert.equal(service,old); assert.ok(alive(old))
        if (step === 'signature-rejected') rejected = true
        else busy = true
      }
      if (step === 'busy-rejected') retryRevision = u.revision
      if (step === 'install' && u.revision > retryRevision && ['error','deferred'].includes(u.phase)) throw Error(label)
    } else {
      assert.equal(u.current,config.version)
      assert.equal(version(low),config.version)
      if (service) upgraded = service
      if (step !== 'verified') continue
      assert.ok(rejected && busy && progress && upgraded && old && upgraded !== old && !alive(old))
      assert.equal(downloads,2,'verified package should be reused')
      for (let n=0; n<100 && [...pids].some(alive); ++n) await wait(200)
      assert.ok(!existsSync(pidFile) && ![...pids].some(alive),'managed process still alive')
      console.log('真实更新通过：0.0.1 →',u.current,low,'服务',old,'→',upgraded,'；重新连接，保留项目、会话、开关；退出后无残留')
      return
    }
  }
  throw Error('desktop upgrade timed out: '+ previous)
}

try {
  for (const name of ['installed','signed','home','project','data']) mkdirSync(join(dir,name))
  writeFileSync(join(dir,'fixture'),'disposable')
  server.listen(0,'127.0.0.1'); await once(server,'listening')
  endpoint = `http://127.0.0.1:${server.address().port}/releases`
  execFileSync(process.execPath,[join(root,'apps/desktop/node_modules/@tauri-apps/cli/tauri.js'),'signer','generate','--ci','--write-keys',key],
    {env:{PATH:'/usr/bin:/bin',CI:'true'},stdio:'ignore'})
  const pub = readFileSync(key+'.pub','utf8').trim()
  build(low,'0.0.1',pub)
  build(high,config.version,pub)
  delete process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD
  signature = await signArchive(high,output,key,pub)
  rmSync(key)
  console.log('独立应用', low,'签名整包',statSync(output).size,'bytes')
  await observe()
} finally {
  server.close(); server.closeAllConnections()
  writeFileSync(join(dir,'quit'),'quit')
  rmSync(key,{force:true})
  for (let n=0; n<80 && [...pids].some(alive); ++n) await wait(250)
  if (![...pids].some(alive) && !existsSync(pidFile)) rmSync(dir,{recursive:true,force:true})
  else console.warn('进程退出未确认，保留临时目录',dir)
}
