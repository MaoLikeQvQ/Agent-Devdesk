import { Button, TextArea, TextField } from '@radix-ui/themes'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { resourceLimits, type GlobalSkillSummary } from '@agent-devdesk/contracts/engine/agent-resources.js'
import { api, json } from '../../../../shared/api/client'
import { Choice, ErrorBox, Field, Modal } from '../../../../shared/ui/ui'
import { t } from '../zh-CN'
import { s } from './zh-CN'

function encode(file: File) {
  return new Promise<{ path: string; data: string }>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error(s.failedRead))
    reader.onload = () => resolve({ path: file.webkitRelativePath, data: String(reader.result).split(',')[1] })
    reader.readAsDataURL(file)
  })
}

export function AddSkill({ created, disabled }: { created: (id: string) => void; disabled: boolean }) {
  const [mode, setMode] = useState<'create' | 'import' | 'bundled'>()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const input = useRef<HTMLInputElement>(null)
  const bundled = useQuery({
    queryKey: ['engine-skills', 'bundled'], enabled: mode === 'bundled',
    queryFn: ({ signal }) => json<{ name: string; description: string }[]>('/api/resources/skills/bundled', { signal }),
  })
  const add = useMutation({
    mutationFn: async (): Promise<GlobalSkillSummary> => {
      if (mode === 'bundled') return api.engine.skills.importBundled(name)
      if (mode === 'import') {
        if (files.length > resourceLimits.importFiles || files.some(f => f.size > resourceLimits.fileBytes) ||
            files.reduce((n, f) => n + f.size, 0) > resourceLimits.importBytes ||
            !files.some(f => /^[^/]+\/SKILL\.md$/.test(f.webkitRelativePath))) throw new Error(s.limit)
        return api.engine.skills.import({ files: await Promise.all(files.map(encode)) })
      }
      return api.engine.skills.create({ name: name.trim(), description: description.trim() })
    },
    onSuccess: result => {
      setMode(undefined)
      created(result.id)
    },
  })
  const labels = { create: s.create, import: s.import, bundled: t.bundled }
  return <div className="library-row">
    {(['create', 'import', 'bundled'] as const).map(id => <Button key={id} type="button" variant="outline" disabled={disabled}
      onClick={() => { add.reset(); setMode(id); setName(''); setDescription(''); setFiles([]) }}>{labels[id]}</Button>)}
    {mode && <Modal title={labels[mode]} onClose={() => { if (!add.isPending) setMode(undefined) }}>
      <form className="form-stack" onSubmit={event => { event.preventDefault(); if (!add.isPending) add.mutate() }}>
        {mode === 'create' && <>
          <Field label={s.name} hint={s.format}>
            <TextField.Root required autoFocus value={name} maxLength={64} disabled={add.isPending} onChange={e => setName(e.target.value)} />
          </Field>
          <Field label={s.description}>
            <TextArea required value={description} maxLength={1024} disabled={add.isPending} onChange={e => setDescription(e.target.value)} />
          </Field>
        </>}
        {mode === 'bundled' && <>
          <ErrorBox error={bundled.error} retry={() => void bundled.refetch()} />
          <Field label={t.bundled} hint={bundled.data?.find(item => item.name === name)?.description}>
            <Choice label={t.bundled} value={name} placeholder={t.choose} disabled={add.isPending}
              options={(bundled.data ?? []).map(item => [item.name, item.name])} onChange={setName} />
          </Field>
        </>}
        {mode === 'import' && <>
          <p>{s.copy}</p><small>{s.limit}</small>
          <input type="file" multiple hidden ref={input} onChange={event => {
            setFiles(Array.from(event.target.files ?? []))
            event.target.value = ''
          }} />
          <Button type="button" variant="outline" disabled={add.isPending} onClick={() => {
            input.current?.setAttribute('webkitdirectory', '')
            input.current?.click()
          }}>{s.choose}</Button>
          {!!files.length && <p>{s.count(files[0].webkitRelativePath.split('/')[0], files.length)}</p>}
        </>}
        <ErrorBox error={add.error} />
        <Button type="submit" loading={add.isPending}
          disabled={mode === 'import' ? !files.length : !name.trim() || mode === 'create' && !description.trim()}>
          {mode === 'create' ? s.create : t.install}
        </Button>
      </form>
    </Modal>}
  </div>
}
