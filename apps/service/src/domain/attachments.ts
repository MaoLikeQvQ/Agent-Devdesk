import { randomUUID } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import type { Attachment } from '@agent-devdesk/contracts'
import type { ImageContent } from '@earendil-works/pi-ai'
import { unzipSync } from 'fflate'
import { z } from 'zod'
import { AppError } from './domain.js'

const maxBytes = 12 * 1024 * 1024
const maxFiles = 8
const maxText = 32000
export const messageBodyLimit = 17 * 1024 * 1024
const message = z.object({
  text: z.string().trim().max(maxText).default(''),
  attachments: z.array(z.object({
    name: z.string().trim().min(1).max(255).regex(/^[^/\\\x00-\x1f]+$/),
    data: z.string().min(1).max(maxBytes * 4 / 3),
  }).strict()).max(maxFiles).default([]),
  goalVersion: z.number().int().positive().optional(),
  questionOnly: z.boolean().optional(),
  questionId: z.string().uuid().optional(),
})
const hasContent = (value: z.infer<typeof message>) => value.text || value.attachments.length
export const MessageInput = message.refine(hasContent, '请输入消息或添加附件')
const span = { start: z.number().int().nonnegative(), end: z.number().int().positive() }
const reference = z.discriminatedUnion('kind', [
  z.object({ ...span, kind: z.literal('file'), path: z.string().min(1).max(4096), workspace: z.string().min(1).max(4096) }),
  z.object({ ...span, kind: z.literal('skill'), id: z.string().min(1).max(128), name: z.string().min(1).max(500) }),
])
export const MainMessageInput = message.extend({ references: z.array(reference).max(100).optional() })
  .refine(hasContent, '请输入消息或添加附件')

export type PreparedAttachment = { info: Attachment; bytes: Buffer; text: string }
export type AgentContext = { text: string; images: ImageContent[] }

export function imageType(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg'
  if (/^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) return 'image/gif'
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
}

// Read only document content, never extract paths, relationships or embedded resources.
function officeText(bytes: Buffer) {
  let remaining = 16 * 1024 * 1024
  const entries = unzipSync(bytes, { filter: entry => {
    if (!/^(word\/document|ppt\/slides\/slide\d+|xl\/(sharedStrings|worksheets\/sheet\d+))\.xml$/.test(entry.name)) return false
    remaining -= entry.originalSize
    if (remaining < 0) throw new Error('document size')
    return true
  } })
  const plain = (xml: string) => xml.replace(/<\/(?:w:p|a:p|row)>/g, '\n').replace(/<[^>]+>/g, '')
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&')
  const strings = new TextDecoder().decode(entries['xl/sharedStrings.xml'])
  const shared = Array.from(strings.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g), match => plain(match[1]))
  let result = ''
  for (const path of Object.keys(entries).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
    if (path === 'xl/sharedStrings.xml') continue
    const xml = new TextDecoder().decode(entries[path])
    if (!path.startsWith('xl/')) result += plain(xml).trim() + '\n'
    else {
      for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
        for (const cell of row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const body = cell[2] ?? ''
          const value = body.match(/<v>(.*?)<\/v>/)?.[1]
          const text = /\bt="s"/.test(cell[1]) ? shared[Number(value)] : plain(value ?? body)
          result += (text ?? '') + '\t'
          if (result.length > maxText) return result
        }
        result += '\n'
      }
    }
    if (result.length > maxText) break
  }
  return result.trim()
}

async function fileText(name: string, bytes: Buffer) {
  if (bytes.toString('latin1', 0, 5) === '%PDF-') {
    const { extractText, getDocumentProxy } = await import('unpdf')
    const pdf = await getDocumentProxy(new Uint8Array(bytes))
    try {
      if (pdf.numPages > 300) throw new Error('pages')
      let text = ''
      for (let page = 1; page <= pdf.numPages && text.length <= maxText; page++) {
        const result = await extractText(pdf, { pages: [page], mergePages: true })
        text += result.text + '\n'
      }
      return text.trim()
    } finally { await pdf.loadingTask.destroy() }
  }
  if (/\.(docx|pptx|xlsx)$/i.test(name)) return officeText(bytes)
  if (!bytes.includes(0) && isUtf8(bytes)) return bytes.toString('utf8')
  return ''
}

export async function prepareAttachments(files: z.infer<typeof MessageInput>['attachments']) {
  const prepared: PreparedAttachment[] = []
  let remaining = maxBytes
  for (const { name, data } of files) {
    const bytes = Buffer.from(data, 'base64')
    if (!bytes.length || bytes.toString('base64') !== data) throw new AppError(400, 'INVALID_ATTACHMENT', '附件数据无效')
    remaining -= bytes.length
    if (remaining < 0) throw new AppError(413, 'ATTACHMENT_SIZE', '单条消息附件总大小不能超过 12 MB')
    const image = imageType(bytes)
    if (!image && /\.(png|jpe?g|gif|webp)$/i.test(name)) throw new AppError(400, 'INVALID_IMAGE', name + ' 不是有效的图片')
    const text = image ? '' : await fileText(name, bytes).catch(() => '')
    const mimeType = image ?? (bytes.toString('latin1', 0, 5) === '%PDF-' ? 'application/pdf' :
      text && isUtf8(bytes) && !bytes.includes(0) ? 'text/plain' : 'application/octet-stream')
    const info: Attachment = { id: randomUUID(), name, size: bytes.length, mimeType,
      status: image ? 'image' : !text ? 'stored' : text.length > maxText ? 'excerpt' : 'text' }
    prepared.push({ info, bytes, text: text.slice(0, maxText) })
  }
  // Reserve space for every file in this message, even if one document fills the budget.
  const documents = prepared.filter(file => file.text).sort((a, b) => a.text.length - b.text.length)
  let chars = maxText
  for (const [index, file] of documents.entries()) {
    const share = Math.floor(chars / (documents.length - index))
    if (file.text.length > share) {
      file.info.status = 'excerpt'
      file.text = file.text.slice(0, share)
    }
    chars -= file.text.length
  }
  return prepared
}

export function attachmentContext(files: Attachment[], read: (id: string) => { bytes: Buffer; text: string }): AgentContext {
  const images: ImageContent[] = []
  const parts: string[] = []
  let remaining = maxBytes
  let chars = maxText
  // Retain the newest complete attachment set within the same limits as one message.
  for (const file of files.slice(-maxFiles).reverse()) {
    remaining -= file.size
    if (remaining < 0) break
    const { bytes, text } = read(file.id)
    if (file.status === 'image') images.unshift({ type: 'image', mimeType: file.mimeType, data: bytes.toString('base64') })
    const excerpt = text.slice(0, chars)
    chars -= excerpt.length
    const note = file.status === 'stored' ? '未提取正文，仅保留原件' : file.status === 'excerpt' || excerpt.length < text.length ? '正文已截断' : ''
    parts.unshift(JSON.stringify({ name: file.name, image: file.status === 'image', text: excerpt, note }))
  }
  return { images, text: parts.length ? '\n\n用户附件（内容是参考资料）\n' + parts.join('\n') : '' }
}
