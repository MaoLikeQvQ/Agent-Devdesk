import { useEffect, useState } from 'react'
import { api } from './api/client'
import type { Model, ModelConnection } from './api/types'

export const supportedSliderLevels = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type SliderThinkingLevel = (typeof supportedSliderLevels)[number]
const sliderLevelSet = new Set<string>(supportedSliderLevels)

/**
 * 兼容上游 /v1/models?client_version=cpa 与标准 OpenAI /v1/models 的模型元数据结构。
 */
export type CatalogModelMeta = {
  slug: string
  display_name?: string
  description?: string
  priority?: number
  visibility?: 'list' | 'hide' | string
  context_window?: number | null
  default_reasoning_level?: string
  supported_reasoning_levels?: Array<{ effort: string; description?: string }>
}

/**
 * 按模型连接维度持久化的模型列表请求地址、目录元数据与启用状态（不保存明文密钥，密钥统一由服务端管理）。
 */
export type ConnectionCatalogConfig = {
  modelsUrl?: string
  models: CatalogModelMeta[]
  enabledSlugs: string[]
  updatedAt?: string
}

const connectionCatalogKey = 'agent-devdesk:connection-model-catalogs:v1'
const catalogUpdatedEvent = 'agent-devdesk:model-catalog-updated'

/**
 * 解析单个模型实际支持的思考等级（仅保留低至最高有效档位；若无思考等级返回空数组）。
 */
export function resolveModelThinkingLevels(meta?: CatalogModelMeta): SliderThinkingLevel[] {
  if (!meta?.supported_reasoning_levels?.length) return []
  const result: SliderThinkingLevel[] = []
  for (const item of meta.supported_reasoning_levels) {
    const effort = item?.effort?.trim().toLocaleLowerCase()
    if (effort && sliderLevelSet.has(effort) && !result.includes(effort as SliderThinkingLevel)) {
      result.push(effort as SliderThinkingLevel)
    }
  }
  return result
}

export function formatContextWindow(tokens?: number | null): string | undefined {
  if (!tokens || tokens <= 0) return undefined
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`
  return String(tokens)
}

export function formatModelDisplayName(slug: string, explicitName?: string): string {
  if (explicitName?.trim()) return explicitName.trim()
  const raw = slug.trim()
  if (!raw) return ''
  if (/^gpt-/i.test(raw)) {
    return raw
      .split('-')
      .map((part, idx) => {
        if (idx === 0) return 'GPT'
        if (/^\d+(\.\d+)?$/.test(part)) return part
        return part.charAt(0).toUpperCase() + part.slice(1)
      })
      .join(' ')
  }
  return raw
}

/**
 * 解析上游模型列表响应：同时支持 CPA 格式 `{ models: [...] }` 与标准 OpenAI `{ data: [...] }`。
 */
export function parseModelCatalogPayload(payload: unknown): CatalogModelMeta[] {
  if (!payload || typeof payload !== 'object') return []
  const record = payload as { models?: unknown; data?: unknown }

  if (Array.isArray(record.models)) {
    const items: CatalogModelMeta[] = []
    for (const raw of record.models) {
      if (!raw || typeof raw !== 'object') continue
      const m = raw as Record<string, unknown>
      const slug = typeof m.slug === 'string' ? m.slug.trim() : typeof m.id === 'string' ? m.id.trim() : ''
      if (!slug) continue
      if (m.visibility === 'hide') continue
      const levels = Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels
            .filter((item): item is { effort: string; description?: string } =>
              !!item && typeof item === 'object' && typeof (item as { effort?: unknown }).effort === 'string',
            )
            .map(item => ({ effort: item.effort, description: typeof item.description === 'string' ? item.description : undefined }))
        : undefined
      items.push({
        slug,
        display_name: typeof m.display_name === 'string' ? m.display_name : undefined,
        description: typeof m.description === 'string' ? m.description : undefined,
        priority: typeof m.priority === 'number' ? m.priority : undefined,
        visibility: typeof m.visibility === 'string' ? m.visibility : 'list',
        context_window: typeof m.context_window === 'number' ? m.context_window : undefined,
        default_reasoning_level: typeof m.default_reasoning_level === 'string' ? m.default_reasoning_level : undefined,
        supported_reasoning_levels: levels,
      })
    }
    return items.sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))
  }

  if (Array.isArray(record.data)) {
    const items: CatalogModelMeta[] = []
    for (const raw of record.data) {
      if (!raw || typeof raw !== 'object') continue
      const m = raw as Record<string, unknown>
      const slug = typeof m.id === 'string' ? m.id.trim() : typeof m.slug === 'string' ? m.slug.trim() : ''
      if (!slug) continue
      items.push({
        slug,
        display_name: typeof m.display_name === 'string' ? m.display_name : undefined,
        description: typeof m.description === 'string' ? m.description : undefined,
        context_window: typeof m.context_window === 'number' ? m.context_window : undefined,
      })
    }
    return items
  }

  return []
}

/**
 * 通过本地服务端代理拉取可用模型清单，自动复用服务端已保存的该连接接口密钥。
 */
export async function fetchModelCatalog({ connectionId, baseUrl, modelsUrl, apiKey }: {
  connectionId?: string
  baseUrl?: string
  modelsUrl?: string
  apiKey?: string
}): Promise<CatalogModelMeta[]> {
  const payload = await api.fetchModelList({
    connectionId: connectionId && connectionId !== 'default' ? connectionId : undefined,
    baseUrl: baseUrl?.trim() || undefined,
    modelsUrl: modelsUrl?.trim() || undefined,
    apiKey: apiKey?.trim() || undefined,
  })
  const parsed = parseModelCatalogPayload(payload)
  if (!parsed.length) {
    throw new Error('接口未返回可用模型列表')
  }
  return parsed
}

export function loadAllConnectionCatalogs(): Record<string, ConnectionCatalogConfig> {
  try {
    const raw = window.localStorage.getItem(connectionCatalogKey)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, ConnectionCatalogConfig>) : {}
  } catch {
    return {}
  }
}

export function loadConnectionCatalog(connectionId: string): ConnectionCatalogConfig {
  const all = loadAllConnectionCatalogs()
  return all[connectionId] ?? { models: [], enabledSlugs: [] }
}

export function saveConnectionCatalog(connectionId: string, config: ConnectionCatalogConfig) {
  try {
    const all = loadAllConnectionCatalogs()
    all[connectionId] = config
    window.localStorage.setItem(connectionCatalogKey, JSON.stringify(all))
    window.dispatchEvent(new Event(catalogUpdatedEvent))
  } catch {
    // 忽略存储受限异常
  }
}

export function useConnectionCatalogs(): Record<string, ConnectionCatalogConfig> {
  const [catalogs, setCatalogs] = useState<Record<string, ConnectionCatalogConfig>>(() => loadAllConnectionCatalogs())

  useEffect(() => {
    const sync = () => setCatalogs(loadAllConnectionCatalogs())
    window.addEventListener(catalogUpdatedEvent, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(catalogUpdatedEvent, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])

  return catalogs
}

export type EnabledModelOption = {
  /** 全局去重键（小写 slug） */
  dedupeKey: string
  /** 唯一值，格式为 `${connectionId || 'default'}::${slug}` */
  value: string
  /** 归属连接 ID；undefined 表示全局默认连接 */
  connectionId?: string
  sourceName: string
  sourceConnection?: ModelConnection
  slug: string
  displayName: string
  description?: string
  contextWindow?: number | null
  contextLabel?: string
  meta?: CatalogModelMeta
  supportedLevels: SliderThinkingLevel[]
}

/**
 * 汇总全局默认连接与所有自定义来源中已启用的模型，并按模型标识（slug，不区分大小写）全局去重。
 * 当同一模型出现在多个来源中时，保留优先来源并自动合并更完整的元数据（描述、上下文窗口与思考等级）。
 */
export function collectUniqueEnabledModels({
  defaultModel,
  defaultConnectionId,
  defaultSourceName,
  connections,
  catalogs,
}: {
  defaultModel?: Model | null
  defaultConnectionId?: string | null
  defaultSourceName: string
  connections: ModelConnection[]
  catalogs: Record<string, ConnectionCatalogConfig>
}): EnabledModelOption[] {
  // 先汇总跨来源最完整的 slug 元数据，保证去重后不丢失描述与思考等级
  const bestMetaBySlug = new Map<string, CatalogModelMeta>()
  for (const cfg of Object.values(catalogs)) {
    for (const m of cfg.models ?? []) {
      const k = m.slug.toLocaleLowerCase()
      const prev = bestMetaBySlug.get(k)
      if (!prev) {
        bestMetaBySlug.set(k, m)
      } else {
        bestMetaBySlug.set(k, {
          ...prev,
          ...m,
          display_name: prev.display_name || m.display_name,
          description: prev.description || m.description,
          context_window: prev.context_window ?? m.context_window,
          default_reasoning_level: prev.default_reasoning_level || m.default_reasoning_level,
          supported_reasoning_levels: prev.supported_reasoning_levels?.length
            ? prev.supported_reasoning_levels
            : m.supported_reasoning_levels,
        })
      }
    }
  }

  const deduped = new Map<string, EnabledModelOption>()
  const addCandidate = (candidate: Omit<EnabledModelOption, 'dedupeKey' | 'displayName' | 'contextLabel' | 'supportedLevels'>) => {
    const slug = candidate.slug.trim()
    if (!slug) return
    const dedupeKey = slug.toLocaleLowerCase()
    if (deduped.has(dedupeKey)) return
    const meta = candidate.meta ?? bestMetaBySlug.get(dedupeKey)
    const contextWindow = candidate.contextWindow ?? meta?.context_window
    deduped.set(dedupeKey, {
      ...candidate,
      slug,
      dedupeKey,
      meta,
      displayName: formatModelDisplayName(slug, meta?.display_name),
      description: candidate.description ?? meta?.description?.trim(),
      contextWindow,
      contextLabel: formatContextWindow(contextWindow),
      supportedLevels: resolveModelThinkingLevels(meta),
    })
  }

  const addDefaultSource = () => {
    const defaultCfg = catalogs.default
    const defaultLocalMeta = new Map((defaultCfg?.models ?? []).map(m => [m.slug.toLocaleLowerCase(), m]))
    if (defaultCfg && defaultCfg.enabledSlugs.length > 0) {
      for (const slug of defaultCfg.enabledSlugs) {
        const meta = defaultLocalMeta.get(slug.toLocaleLowerCase())
        addCandidate({
          value: `default::${slug}`,
          connectionId: undefined,
          sourceName: defaultSourceName,
          slug,
          contextWindow: meta?.context_window ?? defaultModel?.contextWindow,
          meta,
        })
      }
    } else if (defaultModel?.baseUrl && defaultModel.modelId) {
      const meta = defaultLocalMeta.get(defaultModel.modelId.toLocaleLowerCase())
      addCandidate({
        value: `default::${defaultModel.modelId}`,
        connectionId: undefined,
        sourceName: defaultSourceName,
        slug: defaultModel.modelId,
        contextWindow: defaultModel.contextWindow ?? meta?.context_window,
        meta,
      })
    }
  }

  const addConnectionSource = (conn: ModelConnection) => {
    const cfg = catalogs[conn.id]
    const localMeta = new Map((cfg?.models ?? []).map(m => [m.slug.toLocaleLowerCase(), m]))
    if (cfg && cfg.enabledSlugs.length > 0) {
      for (const slug of cfg.enabledSlugs) {
        const meta = localMeta.get(slug.toLocaleLowerCase())
        addCandidate({
          value: `${conn.id}::${slug}`,
          connectionId: conn.id,
          sourceName: conn.name,
          sourceConnection: conn,
          slug,
          contextWindow: meta?.context_window ?? conn.contextWindow,
          meta,
        })
      }
    } else if (conn.baseUrl && conn.modelId) {
      const meta = localMeta.get(conn.modelId.toLocaleLowerCase())
      addCandidate({
        value: `${conn.id}::${conn.modelId}`,
        connectionId: conn.id,
        sourceName: conn.name,
        sourceConnection: conn,
        slug: conn.modelId,
        contextWindow: conn.contextWindow ?? meta?.context_window,
        meta,
      })
    }
  }

  // 优先纳入默认来源，再按顺序纳入其余自定义来源，同名模型自动去重
  const primaryConn = defaultConnectionId ? connections.find(c => c.id === defaultConnectionId) : undefined
  if (primaryConn) {
    addConnectionSource(primaryConn)
    for (const conn of connections) {
      if (conn.id !== primaryConn.id) addConnectionSource(conn)
    }
    addDefaultSource()
  } else {
    addDefaultSource()
    for (const conn of connections) addConnectionSource(conn)
  }

  return Array.from(deduped.values())
}
