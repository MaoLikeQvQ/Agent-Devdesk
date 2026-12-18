import type { ChatCandidate, Skill } from '@agent-devdesk/contracts'
import type { ChatReference } from '@agent-devdesk/contracts/engine/contracts.js'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { AppError } from '../domain/domain.js'
import { fileCandidates } from '../engine/chat-candidates.js'
import { skillMetadata } from '../resources/external-skills.js'
import { availableResources, checkSkill } from '../resources/resources.js'
import type { Store } from '../storage/store.js'
import { within } from '../workspace/files.js'

function projectOf(store: Store, sessionId: string) {
  const session = store.session(sessionId)
  if (session.target !== 'main' || !session.projectId)
    throw new AppError(400, 'INVALID_REFERENCE', '请在项目主会话中引用文件或技能')
  const project = store.project(session.projectId)
  if (realpathSync.native(project.path) !== project.path)
    throw new AppError(409, 'PROJECT_BINDING_CHANGED', '项目目录已变化，请重新核对登记目录')
  return project
}

function mainSkills(store: Store, projectId: string) {
  const role = store.projectRoles(projectId).roles.find(role => role.id === 'main')
  const skills = store.resolveSkills(role?.skillIds ?? [], projectId)
  return availableResources(store, { projectId, target: 'main', skills }).skills
}

function checkedFile(root: string, path: string, workspace: string) {
  try {
    const { rootPath, target } = within(root, path)
    if (workspace === rootPath && realpathSync(target) === target && lstatSync(target).isFile()) return target
  } catch { /* Removed or moved since selection. */ }
  throw new AppError(400, 'INVALID_REFERENCE', '@' + path + '：文件不可用或不属于当前项目')
}

// A Main project can be a plain folder. Keep enumeration bounded and never follow links.
async function folderFiles(workspace: string, query: string) {
  const dirs = ['']
  const items: ChatCandidate[] = []
  let remaining = 10000
  for (const dir of dirs) {
    const folder = join(workspace, dir)
    let entries
    try {
      if (await realpath(folder) !== folder) continue
      entries = await readdir(folder, { withFileTypes: true })
    } catch (error) {
      if (!dir) throw error
      continue
    }
    for (const entry of entries) {
      if (--remaining < 0) return items
      const name = entry.name
      if (name.startsWith('.') || /[\r\n]/.test(name)) continue
      const path = dir + name
      if (entry.isDirectory() && !['node_modules', 'dist', 'target', 'build'].includes(name)) dirs.push(path + '/')
      if (!entry.isFile() || !path.toLowerCase().includes(query)) continue
      items.push({ name, path, workspace })
      if (items.length === 100) return items
    }
  }
  return items
}

export async function discussionCandidates(store: Store, sessionId: string, kind: 'file' | 'skill', q: string): Promise<ChatCandidate[]> {
  const project = projectOf(store, sessionId)
  const query = q.toLowerCase()
  if (kind === 'skill') {
    const items: ChatCandidate[] = []
    for (const { id, name, path } of mainSkills(store, project.id)) {
      try {
        const metadata = skillMetadata(path)
        if (!metadata || metadata.name !== name) continue
        const { description } = metadata
        if ((name + ' ' + description).toLowerCase().includes(query)) items.push({ id, name, description })
      } catch { continue }
      if (items.length === 100) break
    }
    return items
  }
  try {
    const root = await realpath(project.path)
    if (!existsSync(join(root, '.git'))) return await folderFiles(root, query)
    const files = await fileCandidates(root, query)
    return files.filter(file => {
      try { return !/[\r\n]/.test(file.path) && !!checkedFile(root, file.path, file.workspace) }
      catch { return false }
    })
  } catch {
    throw new AppError(503, 'FILE_SEARCH_UNAVAILABLE', '项目文件搜索不可用，请检查项目目录和读取权限')
  }
}

// Validate before saving or consuming a queue item. Resolve skills again in prepareResources at dispatch.
export function discussionFiles(store: Store, sessionId: string, text: string, refs?: ChatReference[], enqueue = false) {
  if (!refs?.length) return ''
  const project = projectOf(store, sessionId)
  let end = 0
  const files = new Set<string>()
  let skills: Skill[] | undefined
  for (const ref of refs) {
    const label = ref.kind === 'file' ? '@' + ref.path : '$' + ref.name
    if (ref.start < end || ref.end !== ref.start + label.length || text.slice(ref.start, ref.end) !== label)
      throw new AppError(400, 'INVALID_REFERENCE', label + '：引用与正文不匹配')
    end = ref.end
    if (ref.kind === 'file') files.add(checkedFile(project.path, ref.path, ref.workspace))
    else if (enqueue) checkSkill(skills ??= mainSkills(store, project.id), ref)
  }
  return [...files].map(file => '\n文件：' + JSON.stringify(file)).join('')
}
