import type { PrivacyAnalysis, PrivacyPreview, PrivacyScope } from '@agent-devdesk/contracts'
import { json } from '../../shared/api/client'
import { privacyCopy as t } from './privacy-zh-CN'

export const textLimit = 32000
export type TextSource = 'attachment' | 'chat' | 'env'

export function previewSource(text: string): TextSource {
  const lines = text.split(/\r?\n/).map(line => line.trimStart()).filter(line => line && !line.startsWith('#'))
  return lines.length && lines.every(line => /^(?:export\s+)?[A-Za-z_][\w.-]*\s*=(?![=>])/.test(line)) ? 'env' : 'chat'
}

export async function privacyFile(file: File) {
  if (!file.size || file.size > textLimit * 4 || /^(image|audio|video)\//.test(file.type) ||
    /\.(?:docx?|xlsx?|pdf|pptx?|zip|gif|jpe?g|png|webp)$/i.test(file.name)) throw new Error(t.invalidFile)
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
  if (!text.trim() || text.length > textLimit || text.includes('\0') || text.startsWith('%PDF-')) throw new Error(t.invalidFile)
  const source: TextSource = /^\.env(?:\.|$)/i.test(file.name) || previewSource(text) === 'env' ? 'env' : 'attachment'
  return { text, source }
}

// Textarea offsets count CRLF as one character. Map back to the literal source
// before asking the service to redact every occurrence.
export function selectedMask(text: string, start: number, end: number) {
  if (start < 0 || start >= end || end > text.length || end - start > 240) return
  for (const match of text.matchAll(/\r\n/g)) {
    if (match.index < start) start++
    if (match.index < end) end++
    else break
  }
  for (const token of text.matchAll(/\[\[.*?\]\]|\[已隐藏\]/g)) {
    if (token.index < end && token.index + token[0].length > start) return
  }
  const literal = text.slice(start, end).trim()
  if (literal && literal.length <= 240 && !/\p{Cs}/u.test(literal)) return literal
}

type PreviewInput = { scope: PrivacyScope; text: string; source: TextSource; localOnlyTerms?: string[]; manualMasks?: string[] }
type Decision = { scope: PrivacyScope; decisionId: string }
type Results = { preview: PrivacyPreview; analyze: PrivacyAnalysis; restore: { text: string }; cancel: { ok: true } }

// Only the preview request contains user text; never send the restored draft back.
export function privacyRequest<A extends keyof Results>(action: A,
  input: A extends 'preview' ? PreviewInput : Decision, signal: AbortSignal) {
  return json<Results[A]>('/api/privacy/' + action, {
    method: 'POST', body: JSON.stringify(input), signal, redirect: 'error', cache: 'no-store',
  })
}
