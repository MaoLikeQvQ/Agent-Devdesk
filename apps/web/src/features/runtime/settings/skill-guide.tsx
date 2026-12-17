import { useState } from 'react'
import { Button } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../../shared/api/client'
import { work } from '../zh-CN'

const key = 'agent-devdesk:skill-intro-v1'
export function SkillGuide({ open }: { open: () => void }) {
  const [dismissed, set] = useState(() => {
    try { return localStorage.getItem(key) === 'seen' } catch { return false }
  })
  const discovery = useQuery({
    queryKey: ['engine-skills','discovered'],
    queryFn: ({signal}) => api.engine.skills.discovered(signal),
    enabled: !dismissed, retry:false, staleTime:30000,
  })
  if (dismissed || !discovery.data || discovery.data.loadedIds.length || !discovery.data.skills.some(s=>s.available)) return null
  function dismiss() {
    set(true)
    try { localStorage.setItem(key, 'seen') } catch { /* Current session only. */ }
  }
  return <div className="runtime-skill-guide">
    <small>{work.chooseSkills}</small>
    <Button variant="soft" size="1" onClick={()=>{dismiss();open()}}>{work.discover}</Button>
    <Button variant="ghost" size="1" onClick={dismiss}>{work.later}</Button>
  </div>
}
