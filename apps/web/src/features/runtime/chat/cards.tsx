import { Button, TextArea } from '@radix-ui/themes'
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { Proposal, Question } from '@agent-devdesk/contracts/engine/contracts.js'
import type { MemoryProposal } from '@agent-devdesk/contracts/engine/memory.js'
import type { EngineProject } from '../../../engine'
import { MarkdownBody, ErrorBox } from '../../../shared/ui/ui'
import { useDraft } from '../../session/drafts'
import { ScopeSummary } from '../../session/scope-summary'
import { chat } from './zh-CN'
import { ProposalPrototypes } from '../prototype'

export function Answer({ question, draftKey, answer }: {
  question: Question
  draftKey: string
  answer: (ids: string[], text: string, clear: () => void) => void
}) {
  const [selected, setSelected] = useState<string[]>([])
  const { draft, edit, clear } = useDraft(draftKey)
  const action = question.kind === 'action' || question.kind === 'confirm'
  return <div className="runtime-card">
    {question.description && <MarkdownBody>{question.description}</MarkdownBody>}
    {question.options?.map(option => {
      const active = selected.includes(option.id)
      return <div key={option.id}>
        <Button size="2" variant={active ? 'solid' : 'soft'} aria-pressed={action ? undefined : active}
          onClick={() => {
            if (action) return answer([option.id], '', () => {})
            setSelected(active ? selected.filter(id => id !== option.id)
              : question.kind === 'multi' ? [...selected, option.id] : [option.id])
          }}>{option.label}{option.recommended && ' · ' + chat.suggested}</Button>
        {option.description && <p>{option.description}</p>}
      </div>
    })}
    {question.purpose === 'task-scope' && <small>{chat.scope}</small>}
    {!action && <>
      <TextArea aria-label={chat.answer} placeholder={chat.answer} maxLength={50000} value={draft.text}
        onChange={event => edit(event.target.value)} />
      <Button disabled={!selected.length && !draft.text.trim()}
        onClick={() => answer(selected, draft.text, () => clear(draft))}>{chat.submit}</Button>
    </>}
  </div>
}

export function ProposalCard({ project, sessionId, proposal, pending, decide }: {
  project: EngineProject
  sessionId: string
  proposal: Proposal
  pending: boolean
  decide: (action: 'confirm' | 'reject', approval?: 'auto' | 'human') => void
}) {
  const [approval, setApproval] = useState<'human' | 'auto'>('human')
  const [path, setPath] = useState('')
  const file = useQuery({
    queryKey: ['engine-file', project.id, project.runtimeId, sessionId, proposal.id, path],
    enabled: !!path,
    queryFn: ({ signal }) => project.session(sessionId).changeFile(proposal.id, path, signal),
  })
  const data = file.data
  const review = proposal.review
  const quick = review?.quick
  const acceptLabel = quick
    ? (approval === 'auto' ? chat.acceptSmallTaskAuto : chat.acceptSmallTask)
    : (approval === 'auto' ? chat.acceptAuto : chat.accept)
  return <div className="runtime-card">
    <strong>{proposal.title}</strong>
    <ScopeSummary goal={proposal.goal} criteria={proposal.criteria} showBoundary={pending}
      verification={quick ? undefined : chat.verification[proposal.verification ?? 'web']} />
    {quick && <>
      <p>{chat.smallTaskExecution} · {chat.verification[proposal.verification ?? 'web']}</p>
      <small>{chat.targetBranch} <code>{quick.baseBranch}</code> · {chat.baseCommit} <code title={quick.baseSha}>{quick.baseSha.slice(0, 12)}</code></small>
    </>}
    {review && !quick && <details>
      <summary>{review.changeName}</summary>
      <div className="runtime-actions">
        {(review.preview?.files ?? review.files).map(item => <Button key={item.path} size="1"
          variant={item.path === path ? 'solid' : 'soft'} onClick={() => setPath(item.path)}>{item.path}</Button>)}
      </div>
      <ErrorBox error={file.error} retry={() => void file.refetch()} />
      {data?.kind === 'markdown' && <MarkdownBody>{data.content}</MarkdownBody>}
      {data?.kind === 'text' && <pre>{data.content}</pre>}
      {data?.kind === 'image' && <img src={'data:' + data.mimeType + ';base64,' + data.base64} alt={path} />}
      {data?.kind === 'unavailable' && chat.unavailable}
    </details>}
    <ProposalPrototypes key={proposal.id} project={project} sessionId={sessionId} proposal={proposal} />
    {pending && !proposal.taskId && <small aria-live="polite">{chat.approvalHint[approval]}</small>}
    {pending && <div className="runtime-actions">
      {!proposal.taskId && <label>{chat.approval} <select value={approval} onChange={event => setApproval(event.target.value === 'auto' ? 'auto' : 'human')}>
        <option value="human">{chat.human}</option><option value="auto">{chat.auto}</option>
      </select></label>}
      <Button onClick={() => decide('confirm', proposal.taskId ? undefined : approval)}>{proposal.taskId ? chat.update : acceptLabel}</Button>
      <Button variant="soft" color="red" onClick={() => decide('reject')}>{chat.reject}</Button>
    </div>}
  </div>
}

export function MemoryCard({ proposal, decide }: { proposal: MemoryProposal; decide: (accept: boolean) => void }) {
  return <div className="runtime-card">
    <strong>{chat.operation[proposal.operation]}{chat.memory}</strong>
    {[proposal.before, proposal.after].map((entry, index) => entry && <div key={index}>
      <small>{index ? chat.after : chat.before} · {entry.role} · {chat.scopeName[entry.scope]} · {entry.type}</small>
      <h4>{entry.title}</h4><pre>{entry.content}</pre>
    </div>)}
    <div className="runtime-actions">
      <Button onClick={() => decide(true)}>{chat.approve}</Button>
      <Button variant="soft" onClick={() => decide(false)}>{chat.reject}</Button>
    </div>
  </div>
}
