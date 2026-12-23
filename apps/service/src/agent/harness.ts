import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DefaultPackageManager, SettingsManager, loadSkills, type PromptTemplate } from '@earendil-works/pi-coding-agent'
import { AppError, type Role } from '../domain/domain.js'
import { run } from '../workspace/commands.js'

const root = basename(import.meta.dirname) === 'dist'
  ? join(import.meta.dirname, 'harness')
  : join(import.meta.dirname, '../harness')
const packages = { main: 'main', taskLead: 'task-lead', worker: 'worker' }

export type BuiltinRoleSkill = { name: string; purpose: string; dir: string; file: string }

const builtinSkillPurposes: Record<string, string> = {
  'devdesk-scope': '只读调查、澄清需求与提交范围卡',
  'devdesk-lead': '拆解分工、核对改动与定向返工',
  'devdesk-worker': '核对写入边界、交付产物与定向检查',
  'devdesk-verify': '对照规格、候选提交与检查回执给出验收结论',
  'ai-workspace-ui': '工作台 React 界面设计、主题与交互核对',
  'codebase-design': '深模块边界与接口设计',
  'investigate-first': '先收集证据定位根因，查明前不盲改代码',
  'surgical-patch': '在最小责任层定点修复并补充回归证明',
  'safe-refactor': '重构前后保持行为一致与接口兼容',
  'verify-and-stop': '构造最小充分验证证据集并如实汇报通过/失败/阻塞',
  'animate-ui': 'React / Radix 轻动效与交互过渡（Animate UI）',
  'vercel-react-best-practices': 'React 渲染与性能优化最佳实践',
  'web-accessibility': '键盘导航、焦点管理与无障碍修复和验证',
  'rust-code-review': '审查桌面端 Rust（src-tauri）所有权、并发与错误处理',
  'rust-style-clippy': 'Rust 代码规范、rustfmt 与 Clippy 告警处理',
  'webapp-testing': '使用 Playwright 启动本地应用并验证前端交互',
  'license-compliance-triage': '核对 npm / Cargo 第三方依赖许可证与合规义务',
}

const roleBuiltinSkillNames: Record<Role['id'], readonly string[]> = {
  main: [
    'devdesk-scope',
    'ai-workspace-ui',
    'codebase-design',
    'investigate-first',
    'license-compliance-triage',
  ],
  taskLead: [
    'devdesk-lead',
    'devdesk-verify',
    'ai-workspace-ui',
    'codebase-design',
    'investigate-first',
    'verify-and-stop',
    'rust-code-review',
    'animate-ui',
    'vercel-react-best-practices',
    'web-accessibility',
    'license-compliance-triage',
  ],
  worker: [
    'devdesk-worker',
    'devdesk-verify',
    'ai-workspace-ui',
    'surgical-patch',
    'safe-refactor',
    'investigate-first',
    'verify-and-stop',
    'animate-ui',
    'vercel-react-best-practices',
    'web-accessibility',
    'rust-style-clippy',
    'rust-code-review',
    'webapp-testing',
  ],
}

// 仅当角色使用默认内置主包时自动提供角色内置技能，自定义主包保持独立。
export function builtinRoleSkills(primary: string | undefined, role: Role['id']): BuiltinRoleSkill[] {
  const expected = join(root, packages[role])
  if (primary !== expected) return []
  const base = join(root, 'builtin-skills')
  return roleBuiltinSkillNames[role].map(name => {
    const dir = join(base, name)
    const file = join(dir, 'SKILL.md')
    const info = statSync(file, { throwIfNoEntry: false })
    if (!info?.isFile() || !info.size || realpathSync(dir) !== dir || realpathSync(file) !== file) {
      invalid('角色内置技能无效：' + name)
    }
    return { name, purpose: builtinSkillPurposes[name] ?? name, dir, file }
  })
}

// A custom primary package owns its workflow, even when the default is also a supplement.
export function mainStageFile(primary: string | undefined, stage: 'explore' | 'propose') {
  const main = join(root, packages.main)
  if (primary !== main) return
  const file = join(main, 'skills', 'openspec-' + stage, 'SKILL.md')
  const info = statSync(file, { throwIfNoEntry: false })
  if (!info?.isFile() || !info.size || realpathSync(file) !== file) invalid('Main 阶段资源无效：openspec-' + stage)
  return file
}

function invalid(reason: string): never {
  throw new AppError(400, 'HARNESS_INVALID', reason)
}

function child(dir: string, entry: string) {
  if (isAbsolute(entry)) invalid('包内资源应使用相对路径')
  const path = realpathSync(resolve(dir, entry))
  const rel = relative(dir, path)
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) invalid('Pi 资源不能位于包外')
  return path
}

function sourcePath(source: string, primary: boolean) {
  if (source.length > 4096 || /[\0\r\n]/.test(source)) invalid('Pi 资源来源无效')
  if (source.startsWith('npm:')) {
    if (!/^npm:(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[a-z0-9~^*][\w.+*-]*)?$/i.test(source)) {
      invalid('请填写 npm:包名 或 npm:包名@版本')
    }
    return source
  }
  if (/^(?:git:|https?:\/\/|ssh:\/\/)/.test(source)) {
    const url = source.replace(/^git:(?!\/\/)/, '')
    const git = /^(?:(?:https?|git):\/\/|ssh:\/\/(?:git@)?|git@)?[\w.-]+(?::\d+)?[/:][\w.-]+(?:\/[\w.-]+)+(?:@[\w][\w./-]*)?$/
    if (!git.test(url) || url.includes('..')) invalid('请填写不含密码或令牌的 Git 仓库来源')
    return source.startsWith('git://') ? 'git:' + source : source
  }
  if (!isAbsolute(source)) invalid('请使用本地绝对路径、npm: 包名或 Git 仓库来源')
  try {
    const path = realpathSync(source)
    if (!primary && statSync(path).isFile()) {
      if (!/\.(?:ts|js|mjs|cjs)$/.test(path)) invalid('Pi 扩展入口必须是 JS 或 TS 文件')
      return path
    }
    const descriptor = child(path, 'package.json')
    const info = statSync(descriptor)
    if (!info.isFile() || info.size > 1024 * 1024) invalid('package.json 应是 1 MB 以内的普通文件')
    const { pi } = JSON.parse(readFileSync(descriptor, 'utf8'))
    if (primary && pi && (!Array.isArray(pi.extensions) || !pi.extensions.length)) {
      invalid('主 Harness 包缺少可加载的扩展：' + source)
    }
    for (const kind of ['extensions', 'prompts', 'themes']) {
      const entries = pi?.[kind]
      if (entries === undefined) continue
      if (!Array.isArray(entries)) invalid('Pi 包资源声明应为路径数组')
      for (const entry of entries) {
        if (typeof entry !== 'string' || !entry || isAbsolute(entry) || entry.split(/[\\/]/).includes('..')) invalid('Pi 资源不能位于包外')
        if (!/[*?!{}\[]/.test(entry)) child(path, entry)
      }
    }
    return path
  } catch (error) {
    if (error instanceof AppError) throw error
    invalid('无法读取 Pi 包或扩展，请核对路径、package.json 和入口文件：' + source)
  }
}

// Saving configuration never installs code. The first source is the required main package.
export function resolveHarness(role: Pick<Role, 'id' | 'harness' | 'extensions'>): string[] {
  const primary = sourcePath(role.harness ?? join(root, packages[role.id]), true)
  return [...new Set([primary, ...role.extensions.map(path => sourcePath(path, false))])]
}

const installations = new Map<string, Promise<void>>()

async function installedPackage(source: string, cache: string, signal: AbortSignal) {
  const dir = join(cache, createHash('sha256').update(source).digest('hex'))
  const receipt = join(dir, 'installed.json')
  // Serialise only this source, so a cancelled caller cannot invalidate another version.
  while (!statSync(receipt, { throwIfNoEntry: false })) {
    signal.throwIfAborted()
    const current = installations.get(dir)
    if (current) {
      await new Promise<void>((done, reject) => {
        const abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        const settled = () => {
          signal.removeEventListener('abort', abort)
          done()
        }
        current.then(settled, settled)
      })
      continue
    }
    const install = async () => {
      await mkdir(cache, { recursive: true, mode: 0o700 })
      const stage = await mkdtemp(join(cache, '.install-'))
      try {
        const result = await run(process.execPath, [join(root, 'install.mjs'), source], {
          cwd: stage, signal, timeout: 120_000, cleanupGroup: true,
          env: { GIT_TERMINAL_PROMPT: '0', npm_config_audit: 'false', npm_config_fund: 'false' },
        })
        if (result.code) invalid('Pi 安装失败，请核对 npm、Git、网络和所选版本：' + source)
        signal.throwIfAborted()
        await rename(stage, dir)
      } finally {
        await rm(stage, { recursive: true, force: true })
      }
    }
    const pending = install()
    installations.set(dir, pending)
    try { await pending } finally { installations.delete(dir) }
  }
  const data = JSON.parse(readFileSync(receipt, 'utf8'))
  if (data.source !== source || typeof data.path !== 'string') invalid('Pi 安装记录与所选来源不匹配')
  return child(realpathSync(dir), data.path)
}

export async function loadHarness(sources: string[], cache: string, signal: AbortSignal) {
  const extensions = new Set<string>()
  const prompts = new Set<string>()
  const themes = new Set<string>()
  for (const [i, source] of sources.entries()) {
    signal.throwIfAborted()
    const checked = sourcePath(source, i === 0)
    try {
      const path = isAbsolute(checked) ? checked : await installedPackage(checked, cache, signal)
      signal.throwIfAborted()
      const manager = new DefaultPackageManager({
        cwd: cache, agentDir: cache,
        settingsManager: SettingsManager.inMemory({ packages: [path] }, { projectTrusted: false }),
      })
      const resources = await manager.resolve(async () => 'error')
      const enabled = (items: typeof resources.extensions) => items
        .filter(item => item.enabled && item.metadata.origin === 'package' && item.metadata.source === path)
        .map(item => {
          if (item.path === path) {
            if (statSync(path).isFile()) return path
            invalid('Pi 包未提供可识别的资源，请检查 package.json：' + source)
          }
          return child(path, relative(path, item.path))
        })
      const entries = enabled(resources.extensions)
      if (i === 0 && !entries.length) invalid('主 Harness 包缺少可加载的扩展：' + source)
      const templates = enabled(resources.prompts)
      const styles = enabled(resources.themes)
      if (!entries.length && !templates.length && !styles.length) invalid('补充包未提供扩展、提示模板或主题：' + source)
      for (const entry of entries) extensions.add(entry)
      for (const template of templates) prompts.add(template)
      for (const style of styles) themes.add(style)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof AppError) throw error
      invalid('Pi 包解析失败，请核对来源和资源声明：' + source)
    }
  }
  return { extensionPaths: [...extensions], promptPaths: [...prompts], themePaths: [...themes] }
}

export function selectedSkills(cwd: string, agentDir: string, paths: string[]) {
  const skillPaths = paths.map(path => {
    const file = join(path, 'SKILL.md')
    if (realpathSync(file) !== file) invalid('所选 Skill 的主说明路径已变化')
    return file
  })
  return loadSkills({ cwd, agentDir, skillPaths, includeDefaults: false })
}

export async function expandUserPrompt(input: { prompt: string; userPrompt?: string; userPromptOffset?: number }, templates: PromptTemplate[]) {
  const { prompt, userPrompt, userPromptOffset: offset } = input
  if (!userPrompt?.startsWith('/') || !templates.length || offset === undefined) return prompt
  if (!prompt.startsWith(userPrompt, offset)) invalid('当前用户消息位置已变化')
  // The Pi package exposes template types but only exports the expander in this SDK module.
  const moduleUrl = new URL('./core/prompt-templates.js', import.meta.resolve('@earendil-works/pi-coding-agent'))
  const { expandPromptTemplate } = await import(moduleUrl.href)
  return prompt.slice(0, offset) + expandPromptTemplate(userPrompt, templates) + prompt.slice(offset + userPrompt.length)
}
