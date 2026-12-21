import { lazy, Suspense, useState, useEffect } from 'react'
import { Button, IconButton, TextField } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, FileText, Folder, RefreshCw } from 'lucide-react'
import type { EngineProject } from '../../../engine'
import { ErrorBox, Loading, MarkdownBody } from '../../../shared/ui/ui'
import { work as t } from '../zh-CN'
import './files.css'

const Editor = lazy(() => import('../../editor/editor'))

type Reader = Pick<EngineProject, 'files' | 'file' | 'search'>
type Props = { project: Reader; cacheId: string; path: string; select: (path: string) => void }
function FolderTree({ project, cacheId, path, select, directory = '' }: Props & { directory?: string }) {
  const entries = useQuery({
    queryKey: ['runtime-files', cacheId, directory],
    queryFn: ({ signal }) => project.files(directory, signal),
  })
  const [expanded, expand] = useState<string[]>([])
  if (!entries.data) return entries.isPending ? <Loading /> : <ErrorBox error={entries.error} retry={entries.refetch} />
  return <div className="file-tree">
    {!entries.data.entries.length && <small>{t.noFiles}</small>}
    {entries.data.entries.map(entry => {
      const open = expanded.includes(entry.path)
      const folder = entry.kind === 'directory'
      return <div key={entry.path}>
        <Button variant="ghost" className="file-button" title={entry.path + (entry.gitIgnored ? ' · ' + t.ignored : '')}
          aria-expanded={folder ? open : undefined} aria-current={entry.path === path} data-ignored={entry.gitIgnored}
          onClick={() => folder ? expand(open ? expanded.filter(i => i !== entry.path) : [...expanded, entry.path]) : select(entry.path)}>
          {folder ? <Folder size={15} fill={open ? 'currentColor' : 'none'} /> : <FileText size={15} />}
          <span>{entry.name}</span>
        </Button>
        {open && <FolderTree project={project} cacheId={cacheId} path={path} select={select} directory={entry.path} />}
      </div>
    })}
  </div>
}

export function ProjectFiles({ project, cacheId }: Pick<Props, 'project' | 'cacheId'>) {
  const [path, setPath] = useState('')
  const [source, setSource] = useState(false)
  const markdown = /\.(md|markdown)$/i.test(path)
  const select = (next: string) => {
    setPath(next)
    setSource(false)
  }
  const [input, setInput] = useState('')
  const [q, search] = useState('')
  const [index, highlight] = useState(0)
  useEffect(() => {
    const timer = window.setTimeout(() => { search(input.trim()); highlight(0) }, 180)
    return () => clearTimeout(timer)
  }, [input])
  const results = useQuery({
    queryKey: ['runtime-search', cacheId, q],
    queryFn: ({ signal }) => project.search(q, signal), enabled: !!q,
  })
  const file = useQuery({
    queryKey: ['runtime-text', cacheId, path],
    queryFn: ({ signal }) => project.file(path, signal), enabled: !!path, gcTime: 0,
  })
  const matches = results.data?.entries ?? []
  const filtering = !!input.trim()
  return <div className="project-browser" data-reading={!!path}>
    <aside>
      <TextField.Root size="1" type="search" maxLength={256} aria-label={t.search} placeholder={t.search} value={input}
        onChange={e => setInput(e.target.value)} onKeyDown={e => {
          if (e.nativeEvent.isComposing || q !== input.trim() || !matches.length) return
          if (e.key === 'Enter' && matches[index]) select(matches[index].path)
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
          e.preventDefault()
          const next = (index + (e.key === 'ArrowUp' ? -1 : 1) + matches.length) % matches.length
          highlight(next)
          document.getElementById('path-match-' + next)?.scrollIntoView({ block: 'nearest' })
        }} />
      <div hidden={filtering}><FolderTree project={project} cacheId={cacheId} path={path} select={select} /></div>
      {filtering && <div>
        {q !== input.trim() || results.isPending ? <Loading /> : results.error ? <ErrorBox error={results.error} retry={results.refetch} /> : <>
          {!matches.length && <p>{t.noFiles}</p>}
          {matches.map((entry, i) => <Button id={'path-match-' + i} variant="ghost" key={entry.path}
            className="file-button" aria-current={index === i} title={entry.path} onClick={() => select(entry.path)}>
            {entry.path}
          </Button>)}
          {results.data?.limited && <p>{t.limited}</p>}
        </>}
      </div>}
    </aside>
    <section>
      {!path ? <p>{t.choose}</p> : <>
        <div className="file-path">
          <IconButton variant="ghost" aria-label={t.up} onClick={() => select('')}><ArrowLeft size={16} /></IconButton>
          <span title={path}>{path}</span><small>{t.readonly}</small>
          {markdown && <Button variant="outline" size="1" onClick={() => setSource(!source)}>
            {source ? t.preview : t.source}
          </Button>}
          <IconButton variant="ghost" aria-label={t.refresh} onClick={() => void file.refetch()}><RefreshCw size={14} /></IconButton>
        </div>
        {file.error ? <ErrorBox error={file.error} retry={file.refetch} /> : !file.data ? <Loading /> :
          markdown && !source ? <div key={path} className="project-markdown-preview" role="region" aria-label={path} tabIndex={0}>
            <MarkdownBody>{file.data.text}</MarkdownBody>
          </div> : <Suspense fallback={<Loading />}>
            <Editor disabled key={path + file.dataUpdatedAt} path={path} content={file.data.text} />
          </Suspense>}
      </>}
    </section>
  </div>
}
