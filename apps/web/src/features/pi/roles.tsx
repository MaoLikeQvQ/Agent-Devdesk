import { piRoles, type PiRole } from '@agent-devdesk/contracts'
import { Checkbox } from '@radix-ui/themes'
import { piCopy as t } from './zh-CN'

export function RoleChecks({ label, roles, set, mainOnly }: {
  label: string; roles: PiRole[]; set: (next: PiRole[]) => void; mainOnly?: boolean
}) {
  return <fieldset className="pi-roles">
    <legend>{label}</legend>
    <div>{piRoles.filter(role => !mainOnly || role === 'main').map(role =>
      <label key={role}><Checkbox checked={roles.includes(role)} onCheckedChange={enabled =>
        set(enabled ? [...roles, role] : roles.filter(id => id !== role))} />{t.role[role]}</label>)}</div>
  </fieldset>
}
