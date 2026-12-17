import { readFileSync } from 'node:fs'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

export default function harness(pi: ExtensionAPI) {
  const instructions = readFileSync(new URL('./instructions.md', import.meta.url), 'utf8').trim()
  if (!instructions) throw new Error('TaskLead 主包缺少角色指令')
  pi.on('before_agent_start', event => {
    event.systemPromptOptions.sections.devdesk_harness = instructions
  })
}
