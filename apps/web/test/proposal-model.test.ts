import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SessionProposal, TaskScope } from '@agent-devdesk/contracts'
import { proposalDocuments, proposalTarget } from '../src/features/session/proposal-model'

const scope: TaskScope = { id: 'range', title: '开发', goal: '', criteria: [] }
const proposal: SessionProposal = {
  id: 'draft', revision: 1, summary: '', files: [{ path: 'proposal.md', content: '主提案' }],
}

test('execution needs both an explicit branch and a Git base', () => {
  assert.equal(proposalTarget(proposal), undefined)
  assert.equal(proposalTarget({ ...proposal, targetBranch: 'main' }), undefined)
  assert.equal(proposalTarget({ ...proposal, baseSha: 'beef' }), undefined)
  assert.deepEqual(proposalTarget({ ...proposal, targetBranch: 'main', baseSha: 'beef' }), { branch: 'main', sha: 'beef' })
})

test('spec and raw document views preserve task identity for duplicate paths and reversed draft order', () => {
  const items = ['api', 'ui'].map(key => ({ key, dependsOn: [], title: '任务' + key, goal: '', criteria: [] }))
  const drafts = ['ui', 'api'].map(key => ({
    ...proposal, id: 'draft-' + key, key, files: [
      { path: 'proposal.md', content: key }, { path: 'specs/domain/spec.md', content: '规格' + key },
    ],
  }))
  const plan = { ...scope, tasks: items }
  const full = { ...proposal, tasks: drafts }
  const files = proposalDocuments(plan, full, false)
  assert.deepEqual(files.flatMap(item => item.files.map(file => file.content)), ['主提案', 'ui', '规格ui', 'api', '规格api'])
  const specs = proposalDocuments(plan, full, true)
  assert.deepEqual(specs.map(item => [item.title, item.files[0].content]), [['任务ui · ui', '规格ui'], ['任务api · api', '规格api']])
  assert.deepEqual(proposalDocuments(scope, proposal, true), [])
})
