import { Button, IconButton } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { Minus, Plus } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Snapshot } from '@agent-devdesk/contracts/engine/contracts.js'
import type { EngineProject } from '../../../engine'
import { ErrorBox, Loading } from '../../../shared/ui/ui'
import { date } from '../../../shared/i18n/zh-CN'
import { t } from '../task/zh-CN'
import { runtime, work } from '../zh-CN'
import { layoutEvolution, evolutionColor, initialEvolutionFrame, EVOLUTION_CARD_WIDTH } from './layout'

export function Evolution({ project, snapshot, onTask }: {
  project: EngineProject; snapshot: Snapshot; onTask: (id: string) => void
}) {
  const {tasks} = snapshot
  const history = useQuery({
    queryKey: ['runtime-evolution', project.runtimeId],
    queryFn: ({signal}) => project.evolution(signal), enabled: !!tasks.length,
  })
  const { refetch } = history
  const layout = useMemo(() => history.data && layoutEvolution(tasks, history.data), [tasks, history.data])
  const canvas = useRef<HTMLDivElement>(null)
  const drag = useRef<{x: number; y: number} | null>(null)
  const [scale, zoom] = useState(1)
  const framed = useRef(false)
  const change = tasks.map(task => task.id + task.updatedAt + task.status).join('/')
  useEffect(() => {
    if (!tasks.length) return
    const timer = window.setTimeout(() => { void refetch({cancelRefetch: false}) }, 650)
    return () => clearTimeout(timer)
  }, [refetch, change, tasks.length])
  function frame(all = false) {
    const el = canvas.current
    if (!el || !layout || !el.clientWidth) return
    const width = el.clientWidth, height = el.clientHeight
    const target = all ? { x: layout.width / 2, y: layout.height / 2, zoom: Math.min(1, width / layout.width, height / layout.height) }
      : initialEvolutionFrame(layout, {width, height})
    zoom(target.zoom)
    requestAnimationFrame(() => el.scrollTo(target.x * target.zoom - width / 2, target.y * target.zoom - height / 2))
    framed.current = true
  }
  useEffect(() => { if (!framed.current) frame() }, [layout])
  if (!tasks.length) return <p>{runtime.empty}</p>
  if (!layout) return history.isPending ? <Loading /> : <ErrorBox error={history.error} retry={history.refetch} />
  return <section className="project-graph">
    <header>
      <span>{work.projectLine}</span>
      {layout.connectors.length > 0 && <span>{work.working}</span>}
      {history.data?.tasks.some(row => row.historyUnavailable) && <small>{work.unavailable}</small>}
      <Button variant="soft" size="1" onClick={() => frame()}>{work.latest}</Button>
      <Button variant="soft" size="1" onClick={() => frame(true)}>{work.fit}</Button>
      <IconButton variant="ghost" aria-label={work.zoomOut} onClick={() => zoom(Math.max(0.1,scale / 1.2))}><Minus size={15}/></IconButton>
      {Math.round(scale*100)}%
      <IconButton variant="ghost" aria-label={work.zoomIn} onClick={() => zoom(Math.min(2, scale * 1.2))}><Plus size={15}/></IconButton>
    </header>
    <ErrorBox error={history.error} retry={history.refetch} />
    <div ref={canvas} tabIndex={0} aria-label={work.graph}
      onPointerDown={e => {
        if (e.button || e.pointerType === 'touch' || (e.target as Element).closest('button')) return
        drag.current = {x:e.clientX+e.currentTarget.scrollLeft, y:e.clientY+e.currentTarget.scrollTop}
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={e => { if (drag.current) e.currentTarget.scrollTo(drag.current.x-e.clientX, drag.current.y-e.clientY) }}
      onLostPointerCapture={() => {drag.current = null}}>
      <div style={{width:layout.width * scale, height:layout.height * scale, overflow:'hidden'}}>
        <div style={{position:'relative',width:layout.width,height:layout.height,transform:'scale('+scale+')',transformOrigin:'top left'}}>
          <svg width={layout.width} height={layout.height} fill="none" strokeWidth={2} aria-hidden>
            {layout.edges.map(edge => <path key={edge.from+':'+edge.to} d={edge.path} stroke={edge.color} />)}
            {layout.connectors.map(edge => <path key={edge.taskId} strokeDasharray="4 3" d={edge.path} stroke="var(--running)" />)}
            {layout.updates.filter(u=>u.project).map(u=><circle key={u.id} cx={u.x} cy={u.y} r={4} fill={u.color}>
              <title>{u.id + ' · ' + date(u.createdAt)}</title></circle>)}
          </svg>
          {[...layout.cards,...layout.standalone].map(({task,x,y,height,merged,history:row}) =>
            <Button key={task.id} variant="outline" style={{left:x,top:y,width:EVOLUTION_CARD_WIDTH,height,borderLeftColor:evolutionColor(task)}}
              title={task.id+' · '+task.title} onClick={() => onTask(task.id)}>
              <strong>{task.title}</strong>
              <small>{t.status[project.board.taskCardStatus(task)]}
                {merged ? ' · '+work.integrated : row.historyUnavailable ? ' · '+work.unavailable : !row.baseId ? ' · '+work.detached : ''}
                {row.latestWorkerOutput && ' · '+row.latestWorkerOutput.text}</small>
            </Button>)}
        </div>
      </div>
    </div>
  </section>
}
