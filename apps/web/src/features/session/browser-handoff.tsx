import { Button } from '@radix-ui/themes'
import { copy } from '../../shared/i18n/zh-CN'

export function BrowserHandoff({ id, disabled, resume }: {
  id?: string
  disabled: boolean
  resume: (id: string) => void
}) {
  if (!id) return null
  return <aside className="browser-handoff">
    <span role="status">{copy.browserHandoff}</span>
    <Button type="button" size="1" disabled={disabled} onClick={() => resume(id)}>
      {copy.resumeBrowser}
    </Button>
  </aside>
}
