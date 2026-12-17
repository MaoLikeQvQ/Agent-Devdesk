// Run Pi's installer in a separate process group so cancellation also stops npm and Git.
import { DefaultPackageManager, SettingsManager } from '@earendil-works/pi-coding-agent'
import { writeFileSync } from 'node:fs'
import { relative, sep } from 'node:path'

const source = process.argv[2]
const cwd = process.cwd()
const manager = new DefaultPackageManager({
  cwd, agentDir: cwd, settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
})
await manager.install(source)
const installed = manager.getInstalledPath(source, 'user')
if (!installed || !installed.startsWith(cwd + sep)) throw new Error('Pi 未安装到受管目录')
writeFileSync('installed.json', JSON.stringify({ source, path: relative(cwd, installed) }))
