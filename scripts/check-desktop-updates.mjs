import { spawnSync } from 'node:child_process'
import { resolve, join, dirname } from 'node:path'
import { readFileSync, existsSync, realpathSync } from 'node:fs'

const desktop = resolve('apps/desktop/src-tauri')
// Prefer the build host's own license. A previously packaged copy is only
// applicable when the bundled node binary matches this toolchain byte for byte.
const node = realpathSync(process.execPath)
const runtime = join(desktop, 'runtime')
if (!process.env.AGENT_DEVDESK_NODE_LICENSE && !existsSync(join(dirname(node), 'Node-LICENSE')) &&
    !existsSync(join(dirname(dirname(node)), 'LICENSE')) && existsSync(join(runtime, 'Node-LICENSE')) &&
    existsSync(join(runtime, 'node')) && readFileSync(node).equals(readFileSync(join(runtime, 'node')))) {
  process.env.AGENT_DEVDESK_NODE_LICENSE = join(runtime, 'Node-LICENSE')
}
const passed = []
function run(command, args, cwd = process.cwd()) {
  console.log('检查', command, ...args)
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', env: { ...process.env, OPENSPEC_TELEMETRY: '0' } })
  if (result.error) throw result.error
  if (result.status === 0) passed.push([command, ...args].join(' '))
  console.log('已通过：', passed.join('；'))
  if (result.status !== 0) process.exit(result.status ?? 1)
}
run('node', ['--check', 'apps/desktop/src-tauri/src/updates/fixture.js'])
run('pnpm', ['test:update-release'])
run('cargo', ['check', '--locked'], desktop)
run('cargo', ['test', '--locked'], desktop)
run('apps/service/node_modules/.bin/openspec', ['validate', '--specs', '--strict'])
run('pnpm', ['typecheck'])
// Keep acceptance builds and procedural macros separate from the developer's active target.
process.env.CARGO_TARGET_DIR = join(desktop, 'target', 'update-ci')
// Keep Mach-O proc macro dylibs intact. Stripping after linking can invalidate
// their ad-hoc signature on Apple Silicon and prevent rustc from loading them.
process.env.CARGO_PROFILE_RELEASE_STRIP = 'none'
run('cargo', ['build', '--locked', '--release', '--features', 'custom-protocol'], desktop)
run('pnpm', ['build:desktop', '--ci'])
run('node', ['scripts/smoke-desktop-updates.mjs'])
run('pnpm', ['test'])
