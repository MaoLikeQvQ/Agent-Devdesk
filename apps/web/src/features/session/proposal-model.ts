import type { SessionProposal, TaskScope } from '@agent-devdesk/contracts'
import { copy } from '../../shared/i18n/zh-CN'

export function proposalTarget(proposal: SessionProposal) {
  const { targetBranch: branch, baseSha: sha } = proposal
  return branch && sha ? { branch, sha } : undefined
}

export function proposalDocuments(scope: TaskScope, proposal: SessionProposal, specs: boolean) {
  const groups = [{
    id: proposal.id, title: scope.tasks ? copy.boardIntegration + ' · ' + scope.title : scope.title, files: proposal.files,
  }, ...(proposal.tasks ?? []).map(task => {
    const item = scope.tasks?.find(item => item.key === task.key)
    return { id: task.id, title: item ? item.title + ' · ' + task.key : task.key, files: task.files }
  })]
  return groups.map(group => ({
    ...group, files: specs ? group.files.filter(file => file.path.startsWith('specs/') && file.path.endsWith('.md')) : group.files,
  })).filter(group => group.files.length)
}
