import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { AppError } from '../domain/domain.js'
import type { Store } from '../storage/store.js'
import { digest, within } from '../workspace/files.js'

function invalid(message: string): never {
  throw new AppError(422, 'SKILL_INVALID', message)
}

function directory(root: string) {
  const files = new Map<string, Buffer>()
  let remaining = 12 * 1024 * 1024
  let count = 0
  function visit(dir: string, prefix: string, depth: number) {
    if (depth > 12) invalid('Skill 目录层级超过 12 层')
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue
      if (++count > 500) invalid('Skill 文件和目录总数超过 500')
      const file = prefix + entry.name
      const { target } = within(root, file)
      if (entry.isDirectory()) visit(target, file + '/', depth + 1)
      else {
        if (!entry.isFile() || realpathSync(target) !== target) invalid('Skill 不能包含符号链接或特殊文件')
        const size = lstatSync(target).size
        remaining -= size
        if (size > 5 * 1024 * 1024 || remaining < 0) invalid('Skill 单个文件最多 5 MB，合计最多 12 MB')
        files.set(file, readFileSync(target))
      }
    }
  }
  visit(root, '', 0)
  const version = digest(JSON.stringify([...files].map(([path, bytes]) => [path, digest(bytes)])))
  return { files, version }
}

function decode(bytes: Buffer) {
  if (bytes.includes(0) || bytes.length > 512 * 1024) return null
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { return null }
}

function skillName(files: Map<string, Buffer>) {
  const text = decode(files.get('SKILL.md') ?? Buffer.alloc(0))
  const header = text?.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1]
  const name = header?.match(/^name:[ \t]*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, '')
  if (!name || !header?.match(/^description:[ \t]*\S/m)) invalid('SKILL.md 须包含有效的 name 和 description')
  return name
}

export const bundledNames = [
  'ai-workspace-ui', 'openspec-explore', 'openspec-propose', 'openspec-apply-change',
  'openspec-update-change', 'openspec-verify-change', 'openspec-sync-specs', 'openspec-archive-change',
  'devdesk-scope', 'devdesk-proposal', 'devdesk-lead', 'devdesk-worker', 'devdesk-verify',
] as const

// tsx runs this module in src/resources. The production bundle lives alongside dist/skills.
const bundledRoot = basename(import.meta.dirname) === 'dist'
  ? join(import.meta.dirname, 'skills')
  : join(import.meta.dirname, '../../../../skills')

export function bundledSkill(name: typeof bundledNames[number]) {
  const root = join(bundledRoot, name)
  if (!bundledNames.includes(name) || realpathSync(root) !== root) invalid('内置 Skill 路径无效')
  const { files } = directory(root)
  if (skillName(files) !== name) invalid('内置 Skill 名称与目录不匹配')
  return files
}

export function registerSkillRoutes(app: FastifyInstance, store: Store, data: string) {
  const path = '/api/resources/skills'
  app.get(path + '/discovered', request => {
    const { projectId } = z.object({ projectId: z.string().uuid().optional() }).strict().parse(request.query)
    return store.externalSkills.discover(projectId ? store.project(projectId) : undefined)
  })
  app.post(path + '/discovered', request => {
    const { version, ids } = z.object({
      version: z.string().min(1),
      ids: z.array(z.string().regex(/^external-[a-f0-9]{64}$/)).refine(items => new Set(items).size === items.length),
    }).strict().parse(request.body)
    store.externalSkills.save(ids, version)
    return store.externalSkills.discover()
  })
  function find(id: string) {
    const skill = store.skills().find(item => item.id === id)
    if (!skill) throw new AppError(404, 'SKILL_MISSING', 'Skill 不存在')
    return skill
  }
  // Publish a new directory only after all files are written. Existing runs keep their original paths.
  function publish(id: string, name: string, files: Map<string, Buffer>) {
    const root = join(data, 'skill-library', randomUUID(), name)
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(name)) invalid('名称须以字母或数字开头，只能包含字母、数字、短横线和下划线')
    if (store.skills().some(item => item.name === name && item.id !== id)) invalid('已有同名 Skill')
    mkdirSync(root, { recursive: true, mode: 0o700 })
    try {
      for (const [file, bytes] of files) {
        const { target } = within(root, file)
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
        writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 })
      }
      directory(root)
      return store.saveSkill({ id, name, path: realpathSync(root) })
    } catch (error) {
      rmSync(dirname(root), { recursive: true, force: true })
      throw error
    }
  }
  app.get(path + '/bundled', () => bundledNames.map(name => {
    const files = bundledSkill(name)
    const description = decode(files.get('SKILL.md')!)?.match(/^description:[ \t]*(.+)$/m)?.[1]?.trim()
    return { name, description }
  }))
  app.post(path + '/bundled', request => {
    const input = z.union([
      z.object({ name: z.enum(bundledNames) }).strict(),
      z.object({ all: z.literal(true) }).strict(),
    ]).parse(request.body)
    const names = 'name' in input ? [input.name] : bundledNames
    const existing = new Set(store.skills().map(skill => skill.name))
    const pending = names.filter(name => !existing.has(name)).map(name => ({ name, files: bundledSkill(name) }))
    return pending.map(({ name, files }) => publish(randomUUID(), name, files))
  })
  app.post(path, request => {
    const body = z.union([
      z.object({ path: z.string().trim().min(1) }).strict(),
      z.object({ name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64) }).strict(),
    ]).parse(request.body)
    const files = 'path' in body ? directory(realpathSync(body.path)).files : new Map([
      ['SKILL.md', Buffer.from('---\nname: ' + body.name + '\ndescription: 请填写适用场景\n---\n\n# ' + body.name + '\n')],
    ])
    return publish(randomUUID(), skillName(files), files)
  })
  app.get(path + '/:id', request => {
    const skill = find(z.object({ id: z.string() }).parse(request.params).id)
    const { files, version } = directory(skill.path)
    const { file } = z.object({ file: z.string().optional() }).parse(request.query)
    if (!file) return { files: [...files.keys()].sort(), version }
    const bytes = files.get(file)
    if (!bytes) invalid('文件不存在')
    return { path: file, version, content: decode(bytes) }
  })
  app.post(path + '/:id', request => {
    const skill = find(z.object({ id: z.string() }).parse(request.params).id)
    const body = z.object({
      action: z.enum(['create', 'edit', 'remove', 'forget']),
      version: z.string(), file: z.string().min(1).max(500).optional(), content: z.string().max(512 * 1024).optional(),
    }).strict().parse(request.body)
    const { files, version } = directory(skill.path)
    if (version !== body.version) throw new AppError(409, 'SKILL_CHANGED', '目录已变化，请保留草稿并重新打开')
    if (body.action === 'forget') {
      const assigned = store.rolesUsingSkills()
      const harness = store.db.prepare("SELECT 1 FROM records, json_each(records.body,'$.skillIds') WHERE records.kind='harness' AND json_each.value=?").get(skill.id)
      if (harness || assigned.some(role => role.skillIds.includes(skill.id))) invalid('请先在角色和 Harness 中解除分配')
      store.db.prepare("DELETE FROM records WHERE kind='skill' AND id=?").run(skill.id)
      return { ok: true }
    }
    const file = body.file
    if (!file || file.includes('\\') || file.includes('\0')) invalid('文件路径无效')
    within(skill.path, file)
    if (body.action === 'create' ? files.has(file) : !files.has(file)) invalid('文件已存在或已移除')
    if (body.action === 'remove') files.delete(file)
    else {
      if (body.content === undefined || Buffer.byteLength(body.content) > 512 * 1024 || body.content.includes('\0')) invalid('只能保存 512 KB 以内的文本')
      files.set(file, Buffer.from(body.content))
    }
    if (skillName(files) !== skill.name) invalid('不能直接修改 Skill 名称')
    return publish(skill.id, skill.name, files)
  })
}
