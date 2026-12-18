import type { ExternalSkill, Project, Skill, SkillDiscovery } from '@agent-devdesk/contracts'
import { parseFrontmatter } from '@earendil-works/pi-coding-agent'
import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { AppError } from '../domain/domain.js'
import { digest } from '../workspace/files.js'

type Source = ExternalSkill['sources'][number]
type Scan = { found: Map<string, ExternalSkill>; partial: boolean }
type Selection = { version: string; skills: ExternalSkill[] }
type Root = { source: Source; path: string }
const excluded = (name: string) => name.startsWith('.') || /^(node_modules|vendor|cache|__pycache__|dist|build)$/i.test(name)
const missing = (error: unknown) => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')

function visible(roots: Root[], path: string) {
  return roots.some(root => {
    const child = relative(root.path, path)
    return !isAbsolute(child) && !child.split(sep).some(excluded)
  })
}

// Only a direct skills root can establish a boundary. An alias may point into
// another verified root of the same scope, never to an arbitrary directory.
function roots(project?: Project, failure?: () => void) {
  const direct: Root[] = []
  const aliases: Root[] = []
  const home = project?.path ?? homedir()
  const env = project ? {} : process.env
  function add(source: Source, anchor: string, folder: string) {
    try {
      const base = realpathSync(anchor)
      if (project && base !== resolve(anchor)) return
      const expected = join(base, folder, 'skills')
      const path = realpathSync(expected)
      if (path === expected) direct.push({ source, path })
      else aliases.push({ source, path })
    } catch (error) { if (!missing(error)) failure?.() }
  }
  if (env.CLAUDE_CONFIG_DIR) add('claude', env.CLAUDE_CONFIG_DIR, '')
  else add('claude', home, '.claude')
  if (env.CODEX_HOME) add('codex', env.CODEX_HOME, '')
  else add('codex', home, '.codex')
  add('shared', home, '.agents')
  if (!project) add('xdg', env.XDG_CONFIG_HOME || home, env.XDG_CONFIG_HOME ? 'agents' : '.config/agents')
  return [...direct, ...aliases.filter(alias => visible(direct, alias.path))]
}

export function skillMetadata(path: string) {
  const file = join(path, 'SKILL.md')
  if (realpathSync(file) !== file) return
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1 || info.size > 512 * 1024) return
    // Read a bounded prefix. Never index the instructions or supporting files.
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, info.size))
    let size = 0
    while (size < buffer.length) {
      const n = readSync(fd, buffer, size, Math.min(1024, buffer.length - size), size)
      if (!n) break
      size += n
      const header = buffer.toString('utf8', 0, size).match(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/)?.[0]
      if (!header) continue
      try {
        const { frontmatter } = parseFrontmatter(header)
        const name = frontmatter.name ?? basename(path)
        const description = frontmatter.description
        if (typeof name === 'string' && name.trim() && typeof description === 'string' && description.trim()) {
          return { name, description }
        }
      } catch { /* Invalid YAML does not invalidate sibling skills. */ }
      return
    }
  } finally { closeSync(fd) }
}

function identity(path: string, name: string, project?: Project) {
  return 'external-' + digest(JSON.stringify([project?.id ?? null, path, name]))
}

async function scan(project?: Project): Promise<Scan> {
  const found = new Map<string, ExternalSkill>()
  let partial = false
  const allowed = roots(project, () => { partial = true })
  const visited = new Set<string>()
  for (const root of allowed) {
    async function visit(dir: string, depth: number) {
      try {
        const path = await realpath(dir)
        if (!visible(allowed, path)) return
        const key = root.source + '/' + path
        if (visited.has(key)) return
        if (depth > 32 || visited.size >= 20000) { partial = true; return }
        visited.add(key)
        const entries = await readdir(path, { withFileTypes: true })
        const main = entries.find(entry => entry.name === 'SKILL.md')
        if (depth && main) {
          if (!main.isFile()) return
          const meta = skillMetadata(path)
          if (!meta) return
          const id = identity(path, meta.name, project)
          const existing = found.get(id)
          if (existing) existing.sources.push(root.source)
          else found.set(id, {
            id, ...meta, path, scope: project ? 'project' : 'global', sources: [root.source],
            available: true, loaded: !!project,
          })
          return
        }
        for (const entry of entries) {
          if (!excluded(entry.name) && (entry.isDirectory() || entry.isSymbolicLink())) {
            await visit(join(path, entry.name), depth + 1)
          }
        }
      } catch (error) { if (!missing(error)) partial = true }
    }
    await visit(root.path, 0)
  }
  return { found, partial }
}

function valid(skill: ExternalSkill, project?: Project) {
  try {
    if (!visible(roots(project), skill.path) || realpathSync(skill.path) !== skill.path) return false
    const current = skillMetadata(skill.path)
    return current && identity(skill.path, current.name, project) === skill.id
  } catch { return false }
}

export class ExternalSkills {
  constructor(private readonly db: Database.Database) {}
  private readonly scans = new Map<string, Scan>()
  private readonly pending = new Map<string, Promise<Scan>>()

  refresh(project?: Project) {
    const key = project?.id ?? 'global'
    const active = this.pending.get(key)
    if (active) return active
    const task = scan(project).then(result => {
      this.scans.set(key, result)
      return result
    }).finally(() => this.pending.delete(key))
    this.pending.set(key, task)
    return task
  }

  private selection(): Selection {
    const row = this.db.prepare("SELECT body FROM records WHERE kind='settings' AND id='externalSkills'").get() as { body: string } | undefined
    return row ? JSON.parse(row.body) : { version: 'initial', skills: [] }
  }

  async discover(project?: Project): Promise<SkillDiscovery> {
    const [global, local] = await Promise.all([this.refresh(), project && this.refresh(project)])
    const selection = this.selection()
    const all = new Map(project ? [] : global.found)
    for (const item of selection.skills) {
      const match = global.found.get(item.id)
      all.set(item.id, { ...(match ?? item), loaded: true, available: !!match })
    }
    if (local) for (const item of local.found.values()) all.set(item.id, item)
    // Preserve the label of a missing assignment so users can remove or replace it explicitly.
    const remembered = this.db.prepare("SELECT body FROM records WHERE kind='externalSkill' AND owner IN ('global',?)")
      .all(project?.id ?? 'global') as { body: string }[]
    for (const row of remembered) {
      const item = JSON.parse(row.body) as ExternalSkill
      if (!all.has(item.id)) all.set(item.id, { ...item, available: false, loaded: false })
    }
    return { version: selection.version, skills: [...all.values()], partial: global.partial || !!local?.partial }
  }

  save(ids: string[], version: string) {
    this.db.transaction(() => {
      const prior = this.selection()
      if (prior.version !== version) throw new AppError(409, 'SKILL_CHANGED', '加载选择已更新，请刷新后重试')
      const found = this.scans.get('global')?.found
      const skills = ids.map(id => {
        const item = found?.get(id)
        if (item && valid(item)) return item
        const saved = prior.skills.find(skill => skill.id === id)
        if (saved) return saved
        throw new AppError(409, 'SKILL_CHANGED', '所选全局技能已失效，请刷新后重试')
      })
      if (prior.skills.length === ids.length && prior.skills.every(item => ids.includes(item.id))) return
      this.db.prepare("INSERT OR REPLACE INTO records VALUES ('settings','externalSkills','',?)")
        .run(JSON.stringify({ version: randomUUID(), skills }))
    })()
  }

  remembered(id: string, projectId?: string | null): ExternalSkill | undefined {
    const row = this.db.prepare("SELECT body FROM records WHERE kind='externalSkill' AND owner IN ('global',?) AND id=?")
      .get(projectId ?? 'global', id) as { body: string } | undefined
    if (row) return JSON.parse(row.body)
  }

  // Recheck persisted identities against their current scope before every handoff.
  resolver(project?: Project, remember = false) {
    const loaded = new Map(this.selection().skills.map(item => [item.id, item]))
    return (id: string): Skill | undefined => {
      let skill = loaded.get(id)
      if (!skill && project) {
        skill = this.scans.get(project.id)?.found.get(id) ?? this.remembered(id, project.id)
        if (skill?.scope !== 'project') return
      }
      if (!skill || !valid(skill, skill.scope === 'project' ? project : undefined)) return
      if (remember) {
        const owner = skill.scope === 'project' ? project!.id : 'global'
        this.db.prepare("INSERT OR REPLACE INTO records VALUES ('externalSkill',?,?,?)")
          .run(id, owner, JSON.stringify(skill))
      }
      return { id, name: skill.name, path: skill.path }
    }
  }
}
