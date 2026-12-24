import { Button, IconButton, Select, Tabs } from '@radix-ui/themes'
import { ArrowUpRight, ChevronDown, Circle, FileText, GitBranch, GitMerge, X } from 'lucide-react'
import { useState, type Ref } from 'react'
import type { PlanItem, SessionProposal, TaskScope } from '@agent-devdesk/contracts'
import { copy } from '../../shared/i18n/zh-CN'
import { Choice, ErrorBox, MarkdownBody } from '../../shared/ui/ui'
import { proposalDocuments, proposalTarget } from './proposal-model'
import './proposal-review.css'

export type ProposalActions = {
  scope: TaskScope
  proposal: SessionProposal
  pending: boolean
  approval: 'auto' | 'human'
  onApproval: (approval: 'auto' | 'human') => void
  adjust: () => void
  confirm: () => void
  replan: () => void
}

function Criteria({ items }: { items: string[] }) {
  return <ul>{items.map((item, i) => <li key={i}>{item}</li>)}</ul>
}

export function PlanScope({ scope, proposal }: { scope: TaskScope; proposal?: SessionProposal }) {
  return <>
    <small>{copy.planPolicy}</small>
    {scope.tasks?.map(item => {
      const draft = proposal?.tasks?.find(part => part.key === item.key)
      const outcome = item.independentOutcome?.trim()
      const showOutcome = outcome && ![item.title, item.goal, ...item.criteria, draft?.summary].some(value => value?.trim() === outcome)
      return <details key={item.key} className="form-details">
        <summary>{item.title} · {item.key}<ChevronDown size={15} /></summary>
        <small>{copy.verificationMode[item.verification ?? 'web']}
          {!!item.dependsOn.length && ' · ' + copy.workerDepends + ' ' + item.dependsOn.join('、')}</small>
        <MarkdownBody>{item.goal}</MarkdownBody>
        {showOutcome && <p><strong>{copy.independentOutcome}</strong> {outcome}</p>}
        <Criteria items={item.criteria} />
        {draft?.summary && <MarkdownBody>{draft.summary}</MarkdownBody>}
      </details>
    })}
  </>
}

function ProposalApproval({ review }: { review: ProposalActions }) {
  const { proposal, approval, pending, onApproval } = review
  const shared = proposal.workspaceMode === 'shared'
  const target = proposalTarget(proposal)
  if (!target) return <small>{copy.missingTarget}</small>
  return <div className="proposal-approval">
    <div className="proposal-target">
      <GitBranch size={14} aria-hidden="true" />
      <code title={target.branch}>{target.branch}</code>
      <code title={target.sha}>{target.sha.slice(0, 8)}</code>
      <span>{copy.taskWorkspaceMode[proposal.workspaceMode ?? 'isolated']}</span>
      <span>{copy.verificationMode[proposal.verification ?? 'web']}</span>
    </div>
    {!shared && <Select.Root size="1" value={approval} disabled={pending} onValueChange={value => {
      if (value === 'auto' || value === 'human') onApproval(value)
    }}>
      <Select.Trigger aria-label={copy.proposalMerge} />
      <Select.Content>
        <Select.Item value="human">{copy.approvalMode.human}</Select.Item>
        <Select.Item value="auto">{copy.approvalMode.auto}</Select.Item>
      </Select.Content>
    </Select.Root>}
    <small aria-live="polite">{shared ? copy.sharedApproval :
      (approval === 'auto' ? copy.autoApprovalHint : copy.manualApprovalHint)(target.branch)}</small>
  </div>
}

function ProposalButtons({ review }: { review: ProposalActions }) {
  const { proposal, approval, pending, adjust, confirm, replan } = review
  return <>
    <Button size="1" type="button" color="gray" variant="soft" disabled={pending} onClick={adjust}>{copy.reviseProposal}</Button>
    {proposalTarget(proposal)
      ? <Button size="1" type="button" className="proposal-confirm" disabled={pending} onClick={confirm}>
          {proposal.workspaceMode === 'shared' ? copy.approveConfirm : approval === 'human' ? copy.createExecute : copy.automaticExecute}
        </Button>
      : <Button size="1" type="button" className="proposal-confirm" disabled={pending} onClick={replan}>{copy.replanFromGit}</Button>}
  </>
}

function PlanOutline({ items }: { items: PlanItem[] }) {
  return <div className="proposal-outline">
    {items.slice(0, 3).map(item => <div key={item.key}><Circle size={11} aria-hidden="true" />{item.title}</div>)}
    {items.length > 3 && <details className="proposal-criteria">
      <summary><ChevronDown size={14} />{copy.proposalMore(items.length - 3)}</summary>
      <ul>{items.slice(3).map(item => <li key={item.key}>{item.title}</li>)}</ul>
    </details>}
    <div><GitMerge size={13} aria-hidden="true" />{copy.boardIntegration}</div>
  </div>
}

export function ProposalCard({ review, open, reject, trigger, expanded }: {
  review: ProposalActions; open: () => void; reject: () => void; trigger: Ref<HTMLButtonElement>; expanded: boolean
}) {
  const { scope, proposal } = review
  return <section className="proposal-card proposal-pending" aria-label={copy.proposalDetails}>
    <div className="proposal-heading">
      <FileText size={17} aria-hidden="true" /><strong>{scope.title}</strong>
      <small>{proposalTarget(proposal) ? copy.proposalPending : copy.draftProposal}</small>
    </div>
    <div className="proposal-goal"><MarkdownBody>{scope.goal}</MarkdownBody></div>
    {scope.tasks && <PlanOutline items={scope.tasks} />}
    <details className="proposal-criteria">
      <summary><ChevronDown size={14} />{copy.criteriaCount(scope.criteria.length)}</summary>
      <Criteria items={scope.criteria} />
    </details>
    <ProposalApproval review={review} />
    <div className="proposal-actions">
      <Button type="button" size="1" variant="ghost" ref={trigger} onClick={open} aria-expanded={expanded}>
        {expanded ? copy.collapseProposal : copy.viewProposal}{expanded ? <X size={14} /> : <ArrowUpRight size={14} />}
      </Button>
      <div className="proposal-actions-end">
        <Button size="1" type="button" variant="ghost" color="gray" disabled={review.pending} onClick={reject}>{copy.rejectProposal}</Button>
        <ProposalButtons review={review} />
      </div>
    </div>
  </section>
}

function ProposalDocuments({ scope, proposal, specs }: Pick<ProposalActions, 'scope' | 'proposal'> & { specs: boolean }) {
  const groups = proposalDocuments(scope, proposal, specs)
  const [part, setPart] = useState('')
  const [path, setPath] = useState('')
  const group = groups.find(group => group.id === part) ?? groups[0]
  if (!group) return <p>{specs ? copy.proposalFilesEmpty : copy.noProposalFiles}</p>
  const file = group.files.find(file => file.path === (path || 'proposal.md')) ?? group.files[0]
  return <div className="proposal-docs">
    {groups.length > 1 && <Choice label={copy.proposalPart} value={group.id}
      options={groups.map(item => [item.id, item.title])} onChange={id => { setPart(id); setPath('') }} />}
    {groups.length === 1 && scope.tasks && <strong>{group.title}</strong>}
    {group.files.length > 1 ? <Choice label={copy.proposalFile} value={file.path}
      options={group.files.map(file => [file.path, file.path])} onChange={setPath} /> : <code>{file.path}</code>}
    {specs ? <MarkdownBody>{file.content}</MarkdownBody> : <pre><code>{file.content}</code></pre>}
  </div>
}

export function ProposalPanel({ review, close, error }: { review: ProposalActions; close: () => void; error: unknown }) {
  const { scope, proposal } = review
  return <div className="proposal-review" onKeyDown={event => {
    if (event.key === 'Escape' && !event.defaultPrevented && event.currentTarget.contains(event.target as Node)) {
      event.preventDefault()
      close()
    }
  }}>
    <div className="proposal-heading">
      <strong>{scope.title}</strong>
      <IconButton type="button" autoFocus aria-label={copy.closeProposal} size="1" variant="ghost" onClick={close}><X size={16} /></IconButton>
    </div>
    <Tabs.Root defaultValue="overview">
      <Tabs.List aria-label={copy.proposalDetails}>
        <Tabs.Trigger value="overview">{copy.proposalOverview}</Tabs.Trigger>
        <Tabs.Trigger value="tasks">{copy.proposalTasks}</Tabs.Trigger>
        <Tabs.Trigger value="specs">{copy.proposalSpecs}</Tabs.Trigger>
        <Tabs.Trigger value="files">{copy.proposalDocs}</Tabs.Trigger>
      </Tabs.List>
      <Tabs.Content value="overview" className="proposal-body-scroll">
        <h3>{copy.scopeReview}</h3>
        <MarkdownBody>{scope.goal}</MarkdownBody>
        <h3>{copy.workerCriteria}</h3>
        <Criteria items={scope.criteria} />
        {proposal.summary && <><h3>{copy.proposalSummary}</h3><MarkdownBody>{proposal.summary}</MarkdownBody></>}
        <small>{copy.agentVerificationSetup}</small>
      </Tabs.Content>
      <Tabs.Content value="tasks" className="proposal-body-scroll">
        {scope.tasks && <>
          <h3>{copy.planSize(scope.tasks.length)}</h3>
          <PlanScope scope={scope} proposal={proposal} />
        </>}
        <h3>{scope.tasks ? copy.boardIntegration + ' · ' : ''}{scope.title}</h3>
        <MarkdownBody>{scope.goal}</MarkdownBody>
        <Criteria items={scope.criteria} />
      </Tabs.Content>
      <Tabs.Content value="specs" className="proposal-body-scroll"><ProposalDocuments {...review} specs /></Tabs.Content>
      <Tabs.Content value="files" className="proposal-body-scroll"><ProposalDocuments {...review} specs={false} /></Tabs.Content>
    </Tabs.Root>
    <div className="proposal-footer">
      <ErrorBox error={error} />
      <ProposalApproval review={review} />
      <div className="proposal-actions-end"><ProposalButtons review={review} /></div>
    </div>
  </div>
}
