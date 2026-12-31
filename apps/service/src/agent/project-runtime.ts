import { closePiSession } from '../pi/session.js'
import { statSync } from 'node:fs'
import type { WorkerPool } from '../workflow/orchestration.js'
import type { LiveActor } from './agent.js'

function stamp(file?: string) {
  if (!file) return
  const info = statSync(file, { throwIfNoEntry: false })
  return info && [info.ino, info.size, info.mtimeMs].join('/')
}

// Active turns own the actor exclusively. Idle actors can be rebuilt from their
// transcripts after a configuration change, project unload or service restart.
export class ProjectRuntime {
  readonly pools = new Map<string, WorkerPool>()
  private readonly actors = new Map<string, { actor: LiveActor; signature: string; stamp: string }>()
  private readonly busy = new Set<string>()
  private closed = false

  get hasActivity() { return this.busy.size > 0 || [...this.pools.values()].some(pool => pool.busy) }

  async use(key: string, file: string | undefined, signature: string, create: () => Promise<LiveActor>,
    run: (actor: LiveActor, reused: boolean) => Promise<string>) {
    if (this.closed || this.busy.has(key)) throw new Error('项目已卸载或该会话正在运行')
    this.busy.add(key)
    let actor: LiveActor | undefined
    try {
      const cached = this.actors.get(key)
      const reuse = !!cached && !cached.actor.capabilities?.closed && cached.signature === signature &&
        cached.actor.file === file && cached.stamp === stamp(file)
      this.actors.delete(key)
      if (cached && !reuse) await closePiSession(cached.actor.session)
      actor = reuse ? cached!.actor : await create()
      const output = await run(actor, reuse)
      const current = stamp(actor.file)
      if (current && !this.closed && !actor.capabilities?.closed) {
        this.actors.set(key, { actor, signature, stamp: current })
        actor = undefined
      }
      return output
    } finally {
      this.busy.delete(key)
      if (actor) await closePiSession(actor.session)
    }
  }

  release(role: 'main' | 'taskLead', ownerDir: string) {
    const key = role + '/' + ownerDir
    const actor = this.actors.get(key)?.actor
    this.actors.delete(key)
    if (actor) return closePiSession(actor.session)
  }

  async close() {
    this.closed = true
    await Promise.allSettled([...this.actors.values()].map(({ actor }) => closePiSession(actor.session)))
    this.actors.clear()
    const pools = [...this.pools.values()]
    this.pools.clear()
    for (const pool of pools) pool.stop()
    await Promise.allSettled(pools.map(pool => pool.wait()))
  }
}

export class ProjectRuntimeManager {
  private readonly projects = new Map<string, ProjectRuntime>()

  get hasActivity() { return [...this.projects.values()].some(project => project.hasActivity) }

  get(projectId: string) {
    let project = this.projects.get(projectId)
    if (!project) this.projects.set(projectId, project = new ProjectRuntime())
    return project
  }

  releaseMain(projectId: string, ownerDir: string) {
    return this.projects.get(projectId)?.release('main', ownerDir)
  }

  async unload(projectId: string) {
    const runtime = this.projects.get(projectId)
    this.projects.delete(projectId)
    await runtime?.close()
  }

  async close() {
    await Promise.all([...this.projects.keys()].map(id => this.unload(id)))
  }
}
