import { Button as AnimatedButton } from '@animate-ui/react/primitives/buttons/button'
import { Button, TextField } from '@radix-ui/themes'
import { useMutation } from '@tanstack/react-query'
import { Folder, FolderOpen, FolderPlus } from 'lucide-react'
import { useEffect, useRef, useState, type DragEvent } from 'react'
import { api } from '../../shared/api/client'
import type { Project, ProjectFolder } from '../../shared/api/types'
import { copy } from '../../shared/i18n/zh-CN'
import { desktop } from '../../shared/platform/desktop'
import { ErrorBox, LoadingLabel, Modal } from '../../shared/ui/ui'
import { FolderPicker } from './folder-picker'

function localDropPath(transfer: DataTransfer) {
  const uri = transfer.getData('text/uri-list').split(/\r?\n/).find((line) => line.startsWith('file://'))
  if (!uri) return
  try {
    const url = new URL(uri)
    if (url.hostname && url.hostname !== 'localhost') return
    const path = decodeURIComponent(url.pathname)
    return /^\/[A-Z]:\//i.test(path) ? path.slice(1) : path
  } catch {
    return undefined
  }
}

export function ProjectForm({ close, onCreated, nativeDrop, nativeDragging }: {
  close: () => void
  onCreated: (project: Project) => void
  nativeDrop?: { path?: string }
  nativeDragging: boolean
}) {
  const [folder, setFolder] = useState<ProjectFolder>()
  const [name, setName] = useState('')
  const [browse, setBrowse] = useState(false)
  const [droppedName, setDroppedName] = useState<string>()
  const [dragging, setDragging] = useState(false)
  const [error, setError] = useState<string>()
  const native = desktop.available()

  function select(value: ProjectFolder) {
    setName((current) => current && current !== folder?.name ? current : value.name)
    setFolder(value)
    setBrowse(false)
    setError(undefined)
  }

  const mutation = useMutation({
    mutationFn: (chosen: ProjectFolder) => api.createProject(chosen.path, name.trim() || undefined),
    onSuccess: (value) => onCreated('project' in value ? value.project : value),
  })
  const inspect = useMutation({
    mutationFn: (path: string) => api.inspectProjectFolder(path),
    onSuccess: (value) => { mutation.reset(); select(value) },
  })
  const choose = useMutation({
    mutationFn: desktop.pickDirectory,
    onSuccess: (path) => { if (path) inspect.mutate(path) },
  })
  const busy = mutation.isPending || inspect.isPending || choose.isPending
  const { mutate: inspectPath, reset: resetInspection } = inspect
  const handledDrop = useRef<typeof nativeDrop>(undefined)

  useEffect(() => {
    if (!nativeDrop || nativeDrop === handledDrop.current || mutation.isPending) return
    handledDrop.current = nativeDrop
    if (nativeDrop.path) {
      resetInspection()
      setError(undefined)
      inspectPath(nativeDrop.path)
    } else setError(copy.oneFolderOnly)
  }, [nativeDrop, inspectPath, resetInspection, mutation.isPending])

  function browserDrop(event: DragEvent) {
    event.preventDefault()
    setDragging(false)
    if (native || busy) return
    setError(undefined)
    const transfer = event.dataTransfer
    const item = Array.from(transfer.items).find((entry) => entry.kind === 'file')
    if (transfer.files.length !== 1 || item?.webkitGetAsEntry?.()?.isFile) {
      setError(transfer.files.length === 1 ? copy.selectFolderError : copy.oneFolderOnly)
      return
    }
    const path = localDropPath(transfer)
    if (path) inspect.mutate(path)
    else {
      setDroppedName(transfer.files[0]?.name)
      setBrowse(true)
    }
  }

  function dismiss() {
    if (mutation.isPending) return
    if (browse) setBrowse(false)
    else close()
  }

  return <Modal title={browse ? copy.chooseSourceFolder : copy.addProject} onClose={dismiss}>
    {browse ? <FolderPicker initialPath={folder?.path} droppedName={droppedName} onSelect={(value) => { mutation.reset(); select(value) }}
      onBack={() => setBrowse(false)} /> :
      <form className="project-form" onSubmit={(event) => {
        event.preventDefault()
        if (folder && !busy) mutation.mutate(folder)
      }}>
        <TextField.Root size="3" aria-label={copy.projectName} placeholder={copy.projectName} value={name} maxLength={120}
          onChange={(event) => setName(event.target.value)}>
          <TextField.Slot><Folder size={17} /></TextField.Slot>
        </TextField.Root>
        <section className="project-source" aria-labelledby="project-source-folder">
          <h3 id="project-source-folder">{copy.sourceFolder}</h3>
          <div className="project-drop-zone" data-dragging={dragging || nativeDragging} data-selected={!!folder} onDrop={browserDrop}
            onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; setDragging(true) } }}
            onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false) }}>
            {folder ? <div className="project-selected-folder">
              <FolderOpen size={22} /><div><strong>{folder.name}</strong><code title={folder.path}>{folder.path}</code></div>
            </div> : <div className="project-drop-prompt">
              <FolderPlus size={24} /><p>{dragging || nativeDragging ? copy.dropFolderActive : copy.dropFolder}</p>
            </div>}
            <Button type="button" variant="soft" disabled={busy} onClick={() => {
              setDroppedName(undefined)
              setError(undefined)
              inspect.reset()
              mutation.reset()
              if (native) choose.mutate()
              else setBrowse(true)
            }}><LoadingLabel pending={choose.isPending || inspect.isPending}>{folder ? copy.changeFolder : copy.chooseSourceFolder}</LoadingLabel></Button>
          </div>
        </section>
        <ErrorBox error={error ?? inspect.error ?? choose.error ?? mutation.error} />
        <div className="dialog-actions">
          <Button type="button" variant="ghost" color="gray" disabled={mutation.isPending} onClick={close}>{copy.cancel}</Button>
          <AnimatedButton asChild tapScale={0.97}>
            <Button type="submit" variant="solid" className="dashboard-primary" disabled={!folder || busy}>
              <LoadingLabel pending={mutation.isPending}>{copy.addProject}</LoadingLabel>
            </Button>
          </AnimatedButton>
        </div>
      </form>}
  </Modal>
}
