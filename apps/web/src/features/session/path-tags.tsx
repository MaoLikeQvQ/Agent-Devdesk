import { IconButton, Tooltip } from '@radix-ui/themes'
import { FileCode, FileText, Folder, X } from 'lucide-react'
import { copy } from '../../shared/i18n/zh-CN'
import { splitPaths, type PathRef } from './path-references'
import type { ReactNode } from 'react'

export function PathTags({ paths, remove, disabled }: { paths: PathRef[]; remove?: (path: string) => void; disabled?: boolean }) {
  if (!paths.length) return null
  const parts = paths.map(({ path }) => path.split(path.startsWith('/') ? '/' : '\\').filter(Boolean))
  const names = parts.map((segments, i) => segments.at(-1) ?? paths[i].path)
  const counts = new Map<string, number>()
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1)
  return <div className="path-tags">
    {paths.map(({ path, directory }, i) => {
      const Icon = directory ? Folder : /\.(tsx?|jsx?|rs|py|css|html|json)$/i.test(path) ? FileCode : FileText
      const label = counts.get(names[i])! > 1 ? parts[i].slice(-2).join('/') : names[i]
      return <Tooltip key={path} content={<span className="path-tooltip">{path}</span>}>
        <span className="path-tag" tabIndex={remove ? undefined : 0}>
          <Icon size={14} /><bdi>{label}</bdi>
          {remove && <IconButton type="button" variant="ghost" size="1" disabled={disabled}
            aria-label={copy.removeAttachment(path)} onClick={() => remove(path)}><X size={13} /></IconButton>}
        </span>
      </Tooltip>
    })}
  </div>
}

export function PathMessage({ text, children }: { text: string; children: (body: string) => ReactNode }) {
  const { paths, body } = splitPaths(text)
  return <><PathTags paths={paths} />{body && children(body)}</>
}
