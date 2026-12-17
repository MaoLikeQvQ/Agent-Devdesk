import { Highlight, HighlightItem } from '@animate-ui/react/primitives/effects/highlight'
import { Button } from '@radix-ui/themes'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Discovery } from './discovery'
import { Managed } from './managed'
import { s } from './zh-CN'
import './skills.css'

export function SkillLibrary({ refresh }: { refresh: () => void }) {
  const [page, setPage] = useState<'external' | 'managed'>('external')
  const client = useQueryClient()
  function changed() {
    void client.invalidateQueries({ queryKey: ['runtime-settings'] })
    void client.invalidateQueries({ queryKey: ['engine-candidates'] })
    refresh()
  }
  return <div className="engine-library">
    <div className="library-tabs-bar" role="group" aria-label={s.library}>
      <Highlight
        mode="parent"
        controlledItems
        value={page}
        click={false}
        className="library-tab-indicator"
        containerClassName="library-tabs"
        transition={{ type: 'spring', stiffness: 420, damping: 34 }}
      >
        {(['external', 'managed'] as const).map(id => <HighlightItem key={id} value={id} asChild>
          <Button type="button" size="1" aria-pressed={page === id} variant="ghost" color="gray"
            className="library-tab-btn" onClick={() => setPage(id)}>{s[id]}</Button>
        </HighlightItem>)}
      </Highlight>
    </div>
    {page === 'external' ? <Discovery refresh={changed} /> : <Managed refresh={changed} />}
  </div>
}
