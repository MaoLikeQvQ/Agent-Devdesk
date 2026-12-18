import { createHash } from 'node:crypto'
import { basename, join } from 'node:path'
import type { ComputeResource, ComputeState } from '@agent-devdesk/contracts'
import type { ModelSettings } from '../domain/domain.js'
import { ModelSettingsStore } from '../engine/model-settings.js'
import { managedModelApi } from '../engine/model-runtime.js'
import type { Store } from '../storage/store.js'
import type { ProjectRegistry } from '../engine/project-registry.js'

export type LocalResource = ModelSettings & { id: string; name: string; source: ComputeResource['source'] }
export type Catalog = { models(): LocalResource[]; projects(): ComputeState['projects'] }

export function makeCatalog(
  store: Store,
  data: string,
  registry: () => ProjectRegistry | undefined,
): Catalog {
  const file = join(data, 'engine', 'model-settings.sqlite')
  return {
    models() {
      const rows: LocalResource[] = []
      function add(source: LocalResource['source'], ref: string, name: string, model: ModelSettings) {
        if (!model.baseUrl || !model.modelId) return
        // Editing the destination or the model must not grant access to its replacement.
        const id = createHash('sha256')
          .update(JSON.stringify([source, ref, model.baseUrl, model.protocol, model.modelId]))
          .digest('hex')
        rows.push({ ...model, id, source, name })
      }
      add('workspace', 'default', '工作区默认连接', store.model())
      for (const row of store.connections()) add('workspace', row.id, row.name, row)
      for (const row of new ModelSettingsStore(file).savedConnections()) {
        add('engine', row.id, row.modelId, { ...row, protocol: managedModelApi(row) })
      }
      return rows
    },
    projects() {
      const local = store.projects()
      const extra = (registry()?.list() ?? []).filter((row) => !local.some((p) => p.path === row.root))
      return [
        ...local.map(({ id, name }) => ({ id, name })),
        ...extra.map((row) => ({ id: row.id, name: basename(row.root) })),
      ]
    },
  }
}
