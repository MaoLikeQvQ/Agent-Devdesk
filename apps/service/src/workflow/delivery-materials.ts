import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { DeliveryMaterial, Task } from '@agent-devdesk/contracts'
import { AppError } from '../domain/domain.js'
import { git } from '../workspace/commands.js'

const execute = promisify(execFile)
const maxBytes = 64 * 1024 * 1024
const imageLimit = 10 * 1024 * 1024
const textTypes = new Set(['.txt', '.md', '.markdown', '.rst', '.log', '.csv', '.tsv', '.json', '.yaml', '.yml', '.toml'])
const hash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const unavailable = () => new AppError(409, 'MATERIAL_UNAVAILABLE', '交付证据不可用或内容已变化，请重新核对')
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function mimeType(name: string, bytes: Buffer) {
  const ext = extname(name).toLowerCase()
  if (bytes.length <= imageLimit) {
    if (ext === '.png' && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
    if (['.jpg', '.jpeg'].includes(ext) && bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg'
    if (ext === '.webp' && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  }
  if (ext === '.mp4' && bytes.toString('latin1', 4, 8) === 'ftyp') return 'video/mp4'
  if (ext === '.webm' && bytes.subarray(0, 4).equals(Buffer.from('1a45dfa3', 'hex'))) return 'video/webm'
  if (bytes.length <= 1024 * 1024 && textTypes.has(ext) && !bytes.includes(0)) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      return 'text/plain; charset=utf-8'
    } catch { /* Invalid UTF-8 stays download-only. */ }
  }
  return 'application/octet-stream'
}

export async function registeredFile(task: Task, codeSha: string, path: string, signal?: AbortSignal) {
  if (task.workspaceMode === 'shared' || !task.worktree || !hash.test(codeSha) || /[\\\x00-\x1f]/.test(path) ||
      path.split('/').some(part => !part || part === '.' || part === '..')) throw unavailable()
  const entry = await git(task.worktree, ['--no-replace-objects', '--literal-pathspecs', 'ls-tree', '-z', codeSha, '--', path], signal)
  const match = /^100(?:644|755) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/.exec(entry)
  if (!match || match[2] !== path || !hash.test(match[1])) throw unavailable()
  const blob = match[1]
  const size = Number(await git(task.worktree, ['--no-replace-objects', 'cat-file', '-s', blob], signal))
  if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) throw unavailable()
  const { stdout } = await execute('git', ['--no-replace-objects', 'cat-file', 'blob', blob], {
    cwd: task.worktree, signal, timeout: 30000, encoding: 'buffer', maxBuffer: maxBytes, windowsHide: true,
  })
  if (stdout.length !== size) throw unavailable()
  return { path, blob, codeSha, size, mimeType: mimeType(path, stdout), digest: digest(stdout), bytes: stdout }
}

export function screenshotPath(task: Task, data: string, screenshot: string) {
  const prefix = '/api/tasks/' + task.id + '/evidence/'
  const file = screenshot.slice(prefix.length)
  if (!screenshot.startsWith(prefix) || !/^[A-Za-z0-9_-]+\.png$/.test(file)) throw unavailable()
  return resolve(data, 'evidence', task.id, file)
}

export async function screenshotBytes(task: Task, data: string, screenshot: string, signal?: AbortSignal) {
  const path = screenshotPath(task, data, screenshot)
  if (await realpath(path) !== path) throw unavailable()
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > imageLimit || stat.nlink !== 1) throw unavailable()
    const bytes = await handle.readFile({ signal })
    if (bytes.length !== stat.size || mimeType(path, bytes) !== 'image/png') throw unavailable()
    return { bytes, mimeType: 'image/png', size: bytes.length, digest: digest(bytes) }
  } finally {
    await handle.close()
  }
}

export async function readMaterial(task: Task, data: string, material: DeliveryMaterial, signal?: AbortSignal): Promise<Buffer> {
  try {
    signal?.throwIfAborted()
    const source = material.kind === 'screenshot'
      ? await screenshotBytes(task, data, material.screenshot, signal)
      : await registeredFile(task, material.codeSha, material.path, signal)
    if (source.digest !== material.digest || source.size !== material.size || source.mimeType !== material.mimeType ||
        (material.kind !== 'screenshot' && (!('blob' in source) || source.blob !== material.blob))) throw unavailable()
    return source.bytes
  } catch {
    signal?.throwIfAborted()
    throw unavailable()
  }
}
