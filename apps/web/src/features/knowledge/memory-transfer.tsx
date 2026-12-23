import type { Project } from '@agent-devdesk/contracts'
import {
  memoryFileLimit, memoryImportSchema, type MemoryExport, type MemoryImport, type MemoryImportResult,
} from '@agent-devdesk/contracts/engine/memory-management.js'
import { Button, Tooltip } from '@radix-ui/themes'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Download, Upload } from 'lucide-react'
import { useRef, useState } from 'react'
import { json, send } from '../../shared/api/client'
import { copy } from '../../shared/i18n/zh-CN'
import { ErrorBox, LoadingLabel, Modal } from '../../shared/ui/ui'
import { resources } from '../resources/zh-CN'
import { t } from '../runtime/knowledge/zh-CN'

async function download() {
  const file = await json<MemoryExport>('/api/resources/memory/export', { cache: 'no-store' })
  const url = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: 'application/json' }))
  try {
    const link = document.createElement('a')
    link.href = url
    link.download = 'knowledge-memories.json'
    link.click()
  } finally { URL.revokeObjectURL(url) }
}

export function MemoryTransfer({ projects, imported }: { projects: Project[]; imported: () => void }) {
  const client = useQueryClient()
  const input = useRef<HTMLInputElement>(null)
  const [preview, setPreview] = useState<MemoryImport>()
  const [exporting, setExporting] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const report = (error: unknown) => setError(error instanceof Error ? error.message : copy.importMemoryFailed)
  const upload = useMutation({
    mutationFn: (file: MemoryImport) => send<MemoryImportResult>('/api/resources/memory/import', file),
    onSuccess: async ({ imported: count, skipped }) => {
      setPreview(undefined)
      setNotice(copy.importMemoryDone(count) + (skipped ? t.importSkipped(skipped) : ''))
      imported()
      await client.invalidateQueries({ queryKey: ['resources'] })
    },
  })
  const save = useMutation({ mutationFn: download, onSuccess: () => setExporting(false) })
  const busy = save.isPending || upload.isPending
  async function choose(file: File) {
    upload.reset()
    setNotice('')
    setError('')
    try {
      if (file.size > memoryFileLimit) throw new Error(t.fileSize)
      const result = memoryImportSchema.safeParse(JSON.parse(await file.text()))
      if (!result.success) throw new Error(copy.importMemoryFailed)
      setPreview(result.data)
    } catch (reason) {
      report(reason instanceof SyntaxError ? copy.importMemoryFailed : reason)
    }
  }

  const counts = new Map<string | null, number>()
  for (const row of preview?.memories ?? []) counts.set(row.projectId, (counts.get(row.projectId) ?? 0) + 1)
  const owners = new Map(projects.map(project => [project.id, project.name]))
  const unknown = [...counts.keys()].some(id => id !== null && !owners.has(id))
  return <>
    <input hidden type="file" ref={input} accept="application/json,.json" onChange={event => {
      const file = event.target.files?.[0]
      event.target.value = ''
      if (file) void choose(file)
    }} />
    <Button size="1" variant="surface" color="gray" className="knowledge-io-btn" disabled={busy}
      onClick={() => input.current?.click()}><Upload size={13} />{copy.importMemory}</Button>
    <Tooltip content={t.exportHint}>
      <Button size="1" variant="surface" color="gray" className="knowledge-io-btn" disabled={busy}
        onClick={() => { save.reset(); setNotice(''); setError(''); setExporting(true) }}>
        <Download size={13} />{t.exportTitle}
      </Button>
    </Tooltip>
    {notice && <small className="success-text" role="status">{notice}</small>}
    <ErrorBox error={error} />
    {preview && <Modal title={copy.importMemory} onClose={() => { if (!busy) setPreview(undefined) }}>
      <div className="form-stack">
        {unknown ? <ErrorBox error={t.unknownProject} /> : <>
          <p>{t.importPreview(preview.memories.length)}</p>
          {[...counts].map(([id, count]) => <strong key={id ?? 'global'}>
            {id === null ? resources.global : owners.get(id)} · {t.count(count)}
          </strong>)}
          {counts.has(null) && <small>{t.globalHint}</small>}
        </>}
        <ErrorBox error={upload.error} />
        <div className="dialog-actions">
          <Button color="gray" variant="soft" disabled={busy} onClick={() => setPreview(undefined)}>{copy.cancel}</Button>
          <Button disabled={busy || unknown} onClick={() => upload.mutate(preview)}>
            <LoadingLabel pending={busy}>{t.startImport}</LoadingLabel>
          </Button>
        </div>
      </div>
    </Modal>}
    {exporting && <Modal title={t.exportTitle} onClose={() => { if (!busy) setExporting(false) }}>
      <div className="form-stack">
        <p>{t.exportHint}</p>
        <ErrorBox error={save.error} />
        <div className="dialog-actions">
          <Button color="gray" variant="soft" disabled={busy} onClick={() => setExporting(false)}>{copy.cancel}</Button>
          <Button disabled={busy} onClick={() => save.mutate()}>
            <LoadingLabel pending={busy}>{copy.exportMemory}</LoadingLabel>
          </Button>
        </div>
      </div>
    </Modal>}
  </>
}
