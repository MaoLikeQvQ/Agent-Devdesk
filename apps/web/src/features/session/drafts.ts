import { create } from 'zustand'
import type { AttachmentUpload } from '@agent-devdesk/contracts'
import type { ChatReference } from '@agent-devdesk/contracts/engine/contracts.js'
import { copy } from '../../shared/i18n/zh-CN'

import { withPaths, type PathRef } from './path-references'

export type Draft = { text: string; files: File[]; references?: ChatReference[]; paths?: PathRef[] }
const empty: Draft = { text: '', files: [] }
export const useDrafts = create<Record<string, Draft>>(() => ({}))

export function clearDraft(id: string, sent: Draft) {
  if (useDrafts.getState()[id] === sent) useDrafts.setState({ [id]: empty })
}

export function useDraft(id: string) {
  const draft = useDrafts(state => state[id] ?? empty)
  const update = (patch: Partial<Draft>) => useDrafts.setState(state => ({ [id]: { ...(state[id] ?? empty), ...patch } }))
  return {
    draft,
    save: (next: Draft) => useDrafts.setState({ [id]: next }),
    edit: (text: string) => update({ text }),
    setFiles: (files: File[]) => update({ files }),
    clear: (sent: Draft) => clearDraft(id, sent),
  }
}

function upload(file: File): Promise<AttachmentUpload> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve({ name: file.name, data: String(reader.result).split(',')[1] })
    reader.onerror = () => reject(new Error(copy.attachmentError(file.name)))
    reader.readAsDataURL(file)
  })
}

export async function messageBody(draft: Draft) {
  return { text: withPaths(draft.text, draft.paths), attachments: await Promise.all(draft.files.map(upload)) }
}
