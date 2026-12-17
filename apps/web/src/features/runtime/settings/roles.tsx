import type { Role, ThinkingLevel } from '@agent-devdesk/contracts/engine/contracts.js'
import type { RoleResourcesView } from '@agent-devdesk/contracts/engine/agent-resources.js'
import { Button, Checkbox, TextArea } from '@radix-ui/themes'
import { useState } from 'react'
import { s } from './skills/zh-CN'
import { Choice, Field } from '../../../shared/ui/ui'
import { Actions, Read, RoleChoice, type Props } from './common'
import { modelOptions } from './models'
import { t } from './zh-CN'

export function Roles(props: Props) {
  const [role, setRole] = useState<Role>('main')
  const { project, refresh } = props
  const main = role === 'main'
  return <>
    <section><RoleChoice role={role} set={setRole} /></section>
    <div key={role}>
      <section>
        <Read project={project} name={['models']} load={project.models.settings}>{settings =>
          <Actions refresh={refresh}>{run => <>
            <Field label={t.roleModel} hint={settings.effective[role].reason ?? settings.effective[role].model ?? undefined}>
              <Choice label={t.roleModel} value={settings.roles[role] ?? ''} options={[['', t.inherit], ...modelOptions(settings)]}
                onChange={id => run(() => project.models.assign({ roles: { [role]: id || null }, expectedRevision: settings.revision }))} />
            </Field>
          </>}</Actions>
        }</Read>
        {role === 'worker' ? <small>{t.worker}</small> :
          <Read project={project} name={['thinking', role]} load={main ? project.mainSettings : project.taskLeadSettings}>{settings =>
            <Actions refresh={refresh}>{run => <Field label={t.thinking} hint={settings.reason ??
              (t.actual + ' · ' + (settings.effectiveThinkingLevel ? t.levels[settings.effectiveThinkingLevel] : t.unknown))}>
              <Choice label={t.thinking} value={settings.thinkingLevel} disabled={!settings.availableThinkingLevels.length}
                options={settings.availableThinkingLevels.map(level => [level, t.levels[level]])}
                onChange={level => run(() => (main ? project.setMainThinking : project.setTaskLeadThinking)(level as ThinkingLevel))} />
            </Field>}</Actions>
          }</Read>}
        <details><summary>{t.harness}</summary>
          <p>{t.path}</p><code>engine/projects/{project.id}/config.json</code>
          <p>{t.how}</p>
          <div>{t.mainPackage} <code>roles.{role}.harness</code></div>
          <div>{t.additional} <code>roles.{role}.packages</code></div>
        </details>
      </section>
      <Read project={project} name={['resources']} load={project.resources.list}>{data => {
        const current = data.roles.find(item => item.role === role)
        return <>
          <section>
            {data.projectInstructions.path && <details><summary>{t.project} · {data.projectInstructions.path}</summary>
              <pre>{data.projectInstructions.content}</pre></details>}
            {current && <Instructions key={current.instructionVersion} resource={current} {...props} />}
          </section>
          <section>
            <strong>{t.skills}</strong>
            <Actions refresh={refresh}>{run => <Button variant="outline" onClick={() => run(project.resources.refresh, undefined, t.refreshed)}>{t.refresh}</Button>}</Actions>
            {data.migrationWarnings?.map(w => <small key={w}>{w}</small>)}
            {!data.skills.length && <small>{t.empty}</small>}
            {data.skills.map(skill => <Actions key={skill.id} refresh={refresh}>{run =>
              <label className="runtime-row">
                <Checkbox checked={skill.roles.includes(role)} disabled={!skill.available && !skill.roles.includes(role)}
                  onCheckedChange={checked => run(() => project.resources.setRoleSkill(role, {
                    skillId: skill.id, selected: checked === true, expectedVersion: skill.selectionVersion,
                  }))} />
                {skill.name} · {t.scopes[skill.scope]} · {skill.sources.map(id => s.sources[id]).join(' + ')} {!skill.available && t.unavailable}
                <small>{skill.directory}</small>
                <small>{skill.description}</small>
              </label>
            }</Actions>)}
          </section>
        </>
      }}</Read>
    </div>
  </>
}

function Instructions({ resource, project, refresh }: Props & { resource: RoleResourcesView }) {
  const [content, set] = useState(resource.instruction)
  return <Actions refresh={refresh}>{run => <>
    <Field label={t.instructions}><TextArea rows={5} value={content} maxLength={100000} onChange={e => set(e.target.value)} /></Field>
    <Button disabled={content === resource.instruction} onClick={() => run(() => project.resources.setInstruction(
      resource.role, { content, expectedVersion: resource.instructionVersion },
    ))}>{t.save}</Button>
  </>}</Actions>
}
