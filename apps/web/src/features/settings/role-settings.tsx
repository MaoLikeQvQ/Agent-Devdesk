import { Badge, Button, TextArea } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, Compass, Cpu, MessageSquare, Save } from 'lucide-react'
import { useMemo, useState } from 'react'
import { SkillAssignments } from '../resources/skill-discovery'
import { api } from '../../shared/api/client'
import { copy, roleLabel } from '../../shared/i18n/zh-CN'
import {
  collectUniqueEnabledModels,
  formatModelDisplayName,
  useConnectionCatalogs,
  type EnabledModelOption,
  type SliderThinkingLevel,
} from '../../shared/model-catalog'
import { roleIds, type ModelConnection, type Project, type Role, type RoleId, type Snapshot } from '../../shared/api/types'
import { Choice, ErrorBox, Field, Loading, LoadingLabel, Modal } from '../../shared/ui/ui'

const roleIcons: Record<RoleId, typeof MessageSquare> = {
  main: MessageSquare,
  taskLead: Compass,
  worker: Cpu,
}

function sameRole(role?: Role, other?: Role) {
  return role?.name === other?.name && role?.instructions === other?.instructions && role?.modelId === other?.modelId && role?.connectionId === other?.connectionId
    && role?.harness === other?.harness && role?.workerSlots === other?.workerSlots
    && role?.thinkingLevel === other?.thinkingLevel
    && JSON.stringify(role?.skillIds) === JSON.stringify(other?.skillIds)
    && JSON.stringify(role?.extensions) === JSON.stringify(other?.extensions)
    && JSON.stringify(role?.tools) === JSON.stringify(other?.tools)
}

function findRoleModelOption(role: Role, options: EnabledModelOption[], connections: ModelConnection[]): EnabledModelOption | undefined {
  if (role.modelId?.trim()) {
    const slugKey = role.modelId.trim().toLocaleLowerCase()
    const exact = options.find(opt => opt.dedupeKey === slugKey && (opt.connectionId ?? '') === (role.connectionId ?? ''))
    if (exact) return exact
    return options.find(opt => opt.dedupeKey === slugKey)
  }
  if (role.connectionId) {
    const conn = connections.find(c => c.id === role.connectionId)
    if (conn?.modelId) {
      return options.find(opt => opt.connectionId === conn.id && opt.dedupeKey === conn.modelId.toLocaleLowerCase())
        ?? options.find(opt => opt.connectionId === conn.id)
    }
  }
  return undefined
}

function roleRouteSummary(
  id: RoleId,
  role: Role,
  options: EnabledModelOption[],
  connections: ModelConnection[],
) {
  if (id === 'main') return copy.masterDynamicRoute
  const matched = findRoleModelOption(role, options, connections)
  const modelLabel = matched
    ? matched.displayName
    : role.modelId?.trim()
      ? formatModelDisplayName(role.modelId.trim())
      : (connections.find(c => c.id === role.connectionId)?.name ?? copy.defaultConnection)
  const thinkingText = role.thinkingLevel && role.thinkingLevel !== 'off'
    ? copy.thinkingLevels[role.thinkingLevel]
    : copy.autoThinkingRoute
  const parts: string[] = [modelLabel, thinkingText]
  if (id === 'worker') parts.push(copy.workerSlotsTag(role.workerSlots ?? 3))
  return parts.join(' · ')
}

function RolesForm({ initial, global, skills, connections, project, sources }: {
  initial: Role[]; global: Role[]; skills: Snapshot['skills']; connections: ModelConnection[]; project?: Project; sources?: Partial<Record<RoleId, string>>
}) {
  const client = useQueryClient()
  const catalogs = useConnectionCatalogs()
  const snapshot = client.getQueryData<Snapshot>(['snapshot'])
  const [editingId, setEditingId] = useState<RoleId | null>(null)
  const [drafts, setDrafts] = useState(initial)
  const [savedRole, setSavedRole] = useState<RoleId | null>(null)

  const enabledModels = useMemo(() => collectUniqueEnabledModels({
    defaultModel: snapshot?.model,
    defaultConnectionId: snapshot?.defaultConnectionId,
    defaultSourceName: connections.length ? copy.directDefault : copy.defaultConnection,
    connections,
    catalogs,
  }), [snapshot?.model, snapshot?.defaultConnectionId, connections, catalogs])

  const defaultActiveModel = useMemo(() => {
    const defaultConn = snapshot?.defaultConnectionId
      ? connections.find(c => c.id === snapshot.defaultConnectionId)
      : undefined
    const slug = (defaultConn?.modelId || snapshot?.model?.modelId || '').toLocaleLowerCase()
    return enabledModels.find(opt => opt.dedupeKey === slug) ?? enabledModels[0]
  }, [snapshot?.defaultConnectionId, snapshot?.model?.modelId, connections, enabledModels])

  const save = useMutation({
    mutationFn: (roles: Role[]) => api.saveRoles(roles, project?.id),
    onSuccess: async () => {
      const target = editingId
      await Promise.all([client.invalidateQueries({ queryKey: ['roles'] }), client.invalidateQueries({ queryKey: ['snapshot'] })])
      setSavedRole(target)
      setEditingId(null)
    },
  })

  function change(id: RoleId, next: Partial<Role>) {
    setDrafts((value) => value.map((role) => role.id === id ? { ...role, ...next } : role))
    save.reset()
    setSavedRole(null)
  }

  function resetRoleDraft(id: RoleId) {
    const base = initial.find((role) => role.id === id)
    if (base) setDrafts((value) => value.map((role) => role.id === id ? base : role))
    save.reset()
    setSavedRole(null)
    setEditingId(null)
  }

  function closeEditor(force = false) {
    if (!editingId || save.isPending) return
    const current = drafts.find((role) => role.id === editingId)
    const original = initial.find((role) => role.id === editingId)
    const dirty = !sameRole(current, original)
    if (!force && dirty && !window.confirm(copy.roleDiscardConfirm)) return
    resetRoleDraft(editingId)
  }

  const overrides = (roles: Role[], omit?: RoleId) => roles.filter((role) => role.id !== omit && (
    sources?.[role.id] === 'project' || !sameRole(role, global.find((base) => base.id === role.id))
  ))

  const submit = () => {
    const payload = drafts.map((role) => ({
      ...role,
      name: role.name.trim(),
      instructions: role.instructions.trim(),
      harness: role.harness?.trim() || undefined,
      modelId: role.modelId?.trim() || undefined,
    }))
    if (payload.every((role) => role.name)) save.mutate(project ? overrides(payload) : payload)
  }

  const editingRole = editingId ? drafts.find((role) => role.id === editingId) : undefined
  const editingOriginal = editingId ? initial.find((role) => role.id === editingId) : undefined
  const editingDirty = editingRole ? !sameRole(editingRole, editingOriginal) : false

  // 当前编辑的 TaskLead / Worker 绑定的模型与实际可选思考等级
  const isExplicitModel = Boolean(editingRole && (editingRole.connectionId || editingRole.modelId?.trim()))
  const matchedOption = editingRole && isExplicitModel ? findRoleModelOption(editingRole, enabledModels, connections) : undefined
  const effectiveOption = matchedOption ?? defaultActiveModel
  const supportedLevels = effectiveOption?.supportedLevels ?? []
  const selectedModelValue = matchedOption?.value ?? ''

  // 若历史已配了不在去重列表内的模型，保留一个只读回显项防止意外丢失
  const modelChoices: [string, string][] = [
    ['', copy.roleFollowDefaultModel + (defaultActiveModel ? ` (${defaultActiveModel.displayName})` : '')],
    ...enabledModels.map((opt): [string, string] => [
      opt.value,
      connections.length > 0 ? `${opt.displayName} · ${opt.sourceName}` : opt.displayName,
    ]),
  ]
  if (editingRole && isExplicitModel && !matchedOption && editingRole.modelId?.trim()) {
    modelChoices.push(['__custom__', formatModelDisplayName(editingRole.modelId.trim())])
  }

  const currentThinkingValue = editingRole?.thinkingLevel && supportedLevels.includes(editingRole.thinkingLevel as SliderThinkingLevel)
    ? editingRole.thinkingLevel
    : ''

  return <section className="roles-list" aria-label={copy.roles}>
    <p className="connection-hint">{copy.builtinRolesHint}</p>
    <div className="role-group">
      {roleIds.map((id) => {
        const current = drafts.find((role) => role.id === id)
        if (!current) return null
        const Icon = roleIcons[id]
        const routeText = roleRouteSummary(id, current, enabledModels, connections)
        const skillCount = current.skillIds.length

        return <div className="role-entry" key={id}>
          <button
            type="button"
            className="role-row-summary"
            aria-haspopup="dialog"
            onClick={() => {
              setEditingId(id)
              setSavedRole(null)
              save.reset()
            }}
          >
            <span className="role-row-icon" aria-hidden="true"><Icon size={15} /></span>
            <span className="role-row-info">
              <span className="role-row-title">
                <strong>{roleLabel[id]}</strong>
                <Badge radius="full" color="gray" variant="soft" size="1">{copy.builtinRoleBadge}</Badge>
                {savedRole === id && <span className="success-text role-row-saved" role="status">{copy.saved}</span>}
              </span>
              <small>{copy.roleSummary[id]}</small>
            </span>
            <span className="role-row-meta">
              <span className="role-row-route" title={routeText}>{routeText}</span>
              <span className="role-row-skills">{copy.roleSkillCount(skillCount)}</span>
            </span>
            <ChevronRight size={14} className="role-row-chevron" aria-hidden="true" />
          </button>
        </div>
      })}
    </div>

    {editingId && editingRole && <Modal title={roleLabel[editingId]} className="role-config-modal" onClose={() => closeEditor(false)}>
      <form className="role-modal-form" onSubmit={(event) => { event.preventDefault(); if (!save.isPending) submit() }}>
        <div className="role-modal-body">
          <p className="role-modal-desc">{copy.roleSummary[editingId]}</p>

          {/* Master 在会话内动态切模型与思考；TaskLead / Worker 从全局去重已启用模型中自选模型与对应思考程度 */}
          {editingId !== 'main' && <div className="settings-field-grid">
            <Field label={copy.roleUseModel}>
              <Choice
                label={copy.roleUseModel}
                value={isExplicitModel && !matchedOption && editingRole.modelId?.trim() ? '__custom__' : selectedModelValue}
                onChange={(value) => {
                  if (!value) {
                    const fallbackLevels = defaultActiveModel?.supportedLevels ?? []
                    const keepThinking = editingRole.thinkingLevel && fallbackLevels.includes(editingRole.thinkingLevel as SliderThinkingLevel)
                      ? editingRole.thinkingLevel
                      : undefined
                    change(editingId, { connectionId: undefined, modelId: undefined, thinkingLevel: keepThinking })
                    return
                  }
                  const picked = enabledModels.find(opt => opt.value === value)
                  if (!picked) return
                  const keepThinking = editingRole.thinkingLevel && picked.supportedLevels.includes(editingRole.thinkingLevel as SliderThinkingLevel)
                    ? editingRole.thinkingLevel
                    : undefined
                  change(editingId, {
                    connectionId: picked.connectionId,
                    modelId: picked.slug,
                    thinkingLevel: keepThinking,
                  })
                }}
                options={modelChoices}
              />
            </Field>

            {supportedLevels.length > 0 && <Field label={copy.thinking}>
              <Choice
                label={copy.thinking}
                value={currentThinkingValue}
                onChange={value => change(editingId, { thinkingLevel: (value || undefined) as Role['thinkingLevel'] })}
                options={[
                  ['', copy.autoThinkingOption],
                  ...supportedLevels.map((level): [string, string] => [level, copy.thinkingLevels[level]]),
                ]}
              />
            </Field>}

            {editingId === 'worker' && <Field label={copy.workerSlots}>
              <Choice label={copy.workerSlots} value={String(editingRole.workerSlots ?? 3)}
                onChange={value => change(editingId, { workerSlots: value === '8' ? 8 : 3 })}
                options={[['3', '3'], ['8', '8']]} />
            </Field>}
          </div>}

          <Field label={copy.roleInstructions}>
            <TextArea rows={4} maxLength={20000} placeholder={copy.roleInstructionsPlaceholder} value={editingRole.instructions} onChange={(event) => change(editingId, { instructions: event.target.value })} />
          </Field>

          <div className="role-subsection">
            <div className="role-subsection-head">
              <span className="role-subsection-label">{copy.roleSkills}</span>
              <Badge radius="full" color="gray" variant="soft" size="1">{copy.roleSkillCount(editingRole.skillIds.length)}</Badge>
            </div>
            <SkillAssignments key={editingId} managed={skills} projectId={project?.id} selected={editingRole.skillIds}
              onChange={skillIds => change(editingId, { skillIds })} />
          </div>

          <ErrorBox error={save.error} />
        </div>

        <div className="role-modal-footer">
          <Button type="button" size="1" variant="ghost" color="gray" disabled={save.isPending} onClick={() => closeEditor(true)}>
            {copy.cancel}
          </Button>
          <Button type="submit" size="1" variant="solid" className="dashboard-primary" disabled={save.isPending || !editingDirty}>
            <Save size={13} /><LoadingLabel pending={save.isPending}>{copy.save}</LoadingLabel>
          </Button>
        </div>
      </form>
    </Modal>}
  </section>
}

export function RolesSettings({ skills, global, connections, project }: { skills: Snapshot['skills']; global: Role[]; connections: ModelConnection[]; project?: Project }) {
  const query = useQuery({ queryKey: ['roles', project?.id ?? 'global'], queryFn: ({ signal }) => api.roles(project?.id, signal) })
  if (query.isPending) return <Loading />
  if (query.isError) return <ErrorBox error={query.error} retry={() => void query.refetch()} />
  const roles = Array.isArray(query.data) ? query.data : query.data.roles
  const sources = Array.isArray(query.data) ? undefined : query.data.sources
  return <RolesForm key={JSON.stringify([roles, sources])} initial={roles} sources={sources} global={global} skills={skills} connections={connections} project={project} />
}
