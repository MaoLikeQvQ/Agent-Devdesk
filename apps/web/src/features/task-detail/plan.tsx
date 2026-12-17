import { Button } from '@radix-ui/themes'
import { ClipboardList, FileText, GitCompareArrows } from 'lucide-react'
import { lazy, Suspense, useState } from 'react'
import { copy } from '../../shared/i18n/zh-CN'
import type { Detail } from '../../shared/api/types'
import { Choice, Empty, Loading, MarkdownBody } from '../../shared/ui/ui'

const Editor = lazy(() => import('../editor/editor'))

export function Plan({ detail }: { detail: Detail }) {
  const [version, setVersion] = useState<number>()
  const [target, setTarget] = useState('')
  const [compare, setCompare] = useState(false)
  const current = detail.proposal
  const proposals = [...new Map([...(detail.proposalHistory ?? []), ...(current ? [current] : [])].map((item) => [item.revision, item])).values()]
    .sort((a, b) => b.revision - a.revision)
  const proposal = proposals.find((item) => item.revision === version) ?? current ?? proposals[0]
  if (!proposal) return <div className="panel"><Empty icon={<ClipboardList size={24} />} title={copy.noProposal} /></div>
  const previous = proposals.find((item) => item.revision < proposal.revision)
  const options = [...new Set([...proposal.files.map((item) => item.path), ...(compare && previous ? previous.files.map((item) => item.path) : [])])]
  const path = options.includes(target) ? target : options[0]
  const file = proposal.files.find((item) => item.path === path)
  const past = previous?.files.find((item) => item.path === path)

  return (
    <section className="panel proposal">
      <div className="panel-heading">
        <h2><ClipboardList size={18} />{copy.proposalFiles}</h2>
        <div className="grouper">
          <Choice label={copy.proposalFiles} value={String(proposal.revision)} onChange={(value) => setVersion(Number(value))}
            options={proposals.map((item) => [String(item.revision), copy.planVersion(item.revision)])} />
          <Button type="button" variant="ghost" className={'button button-small' + (compare ? ' button-selected' : '')} disabled={!previous} aria-pressed={compare && !!previous} onClick={() => setCompare((value) => !value)}>
            <GitCompareArrows size={15} />{previous ? copy.compareVersion : copy.compareUnavailable}
          </Button>
        </div>
      </div>
      {detail.task.changeId && <div className="context-line"><span>{copy.changeId}</span><code>{detail.task.changeId}</code></div>}
      <div className="split-pane">
        <nav className="file-rail" aria-label={copy.proposalFiles}>
          {options.map((item) => <Button type="button" variant="ghost" className="file-button" aria-current={item === path} key={item} title={item} onClick={() => setTarget(item)}>
            <FileText size={15} /><span>{item.split('/').at(-1)}</span>
          </Button>)}
        </nav>
        <div className="proposal-body">
          {!path && <Empty title={copy.noProposalFiles} />}
          {path && <div className="file-path"><code>{path}</code></div>}
          {path && compare && previous ? (
            <>
              {!file && <div className="context-line">{copy.removedFileLabel}</div>}
              {!past && <div className="context-line">{copy.newFileLabel}</div>}
              <Suspense fallback={<Loading />}><Editor key={proposal.revision + ':' + path} path={path} content={file?.content ?? ''} original={past?.content ?? ''} disabled /></Suspense>
            </>
          ) : file && (file.path.endsWith('.md') ? <MarkdownBody>{file.content}</MarkdownBody> : <pre className="log-detail">{file.content}</pre>)}
        </div>
      </div>
    </section>
  )
}
