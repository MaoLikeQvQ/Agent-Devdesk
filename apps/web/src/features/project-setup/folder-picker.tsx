import { Button, IconButton, TextField, Tooltip } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { ArrowUp, ChevronRight, FolderClosed, Search } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../shared/api/client'
import type { ProjectFolder } from '../../shared/api/types'
import { copy } from '../../shared/i18n/zh-CN'
import { ErrorBox, Loading } from '../../shared/ui/ui'

export function FolderPicker({ initialPath, droppedName, onSelect, onBack }: {
  initialPath?: string
  droppedName?: string
  onSelect: (folder: ProjectFolder) => void
  onBack: () => void
}) {
  const [path, setPath] = useState(initialPath)
  const [filter, setFilter] = useState('')
  const directory = useQuery({
    queryKey: ['project-folders', path ?? 'home'],
    queryFn: ({ signal }) => api.projectFolders(path, signal),
  })
  const result = directory.data
  const needle = filter.trim().toLocaleLowerCase()
  const folders = result?.folders.filter((folder) => folder.name.toLocaleLowerCase().includes(needle)) ?? []

  function navigate(next: string) {
    setFilter('')
    setPath(next)
  }

  return <div className="folder-picker">
    {droppedName && <p className="muted">{copy.confirmDroppedFolder(droppedName)}</p>}
    <div className="folder-picker-toolbar">
      <Tooltip content={copy.goUpFolder}>
        <IconButton type="button" variant="outline" color="gray" aria-label={copy.goUpFolder}
          disabled={!result?.parent} onClick={() => { if (result?.parent) navigate(result.parent) }}><ArrowUp size={16} /></IconButton>
      </Tooltip>
      <code title={result?.folder.path}>{result?.folder.path ?? path}</code>
    </div>
    <TextField.Root autoFocus type="search" value={filter} aria-label={copy.searchFolders} placeholder={copy.searchFolders} onChange={(event) => setFilter(event.target.value)} onKeyDown={(event) => {
      if (event.key === 'Enter' && !event.nativeEvent.isComposing && folders.length === 1) navigate(folders[0].path)
    }}>
      <TextField.Slot><Search size={15} /></TextField.Slot>
    </TextField.Root>
    <div className="folder-picker-list">
      {directory.isPending && <Loading />}
      <ErrorBox error={directory.error} retry={() => void directory.refetch()} />
      {result && folders.map((folder) => <Button key={folder.path} type="button" variant="ghost" className="folder-picker-row"
        onClick={() => navigate(folder.path)}><FolderClosed size={16} /><span>{folder.name}</span><ChevronRight size={15} /></Button>)}
      {result && !folders.length && <p className="muted">{copy.noSubfolders}</p>}
    </div>
    <div className="dialog-actions">
      <Button type="button" variant="ghost" color="gray" onClick={onBack}>{copy.cancel}</Button>
      <Button type="button" variant="solid" className="dashboard-primary" disabled={!result}
        onClick={() => { if (result) onSelect(result.folder) }}>{copy.useFolder}</Button>
    </div>
  </div>
}
