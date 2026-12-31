import { AlertDialog, Button, Progress, Switch } from '@radix-ui/themes'
import { Download, LoaderCircle, RefreshCw } from 'lucide-react'
import * as React from 'react'
import { copy, locale } from '../../shared/i18n/zh-CN'
import type { UpdateBridge, UpdateSnapshot } from '../../shared/platform/desktop-update'
import { canCheck, canInstall, updateSession, type UpdateState } from './update-session'

const t = copy.updates
const size = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 })
function bytes(value: number) {
  if (value >= 1_000_000) return `${size.format(value / 1_000_000)} MB`
  if (value >= 1_000) return `${size.format(value / 1_000)} kB`
  return `${value} B`
}

function DownloadProgress({ downloaded, total }: UpdateSnapshot) {
  const known = total !== undefined && total > 0 && downloaded <= total
  const percent = known ? Math.floor(downloaded * 100 / total) : undefined
  return <div className="update-progress">
    <span>{t.downloaded(bytes(downloaded))}{known && ` / ${bytes(total)} · ${percent}%`}</span>
    {known && <Progress size="1" aria-label={t.progress} value={percent} />}
  </div>
}

function status({ phase, error, retryAfter }: UpdateSnapshot) {
  const reason = error && t.errors[error]
  if (phase === 'deferred') return t.phase.deferred + (reason || t.errors.unknown)
  if (phase !== 'error') return t.phase[phase]
  if (error === 'limited' && retryAfter) {
    return t.errors.limited + t.retryAfter(/^\d+$/.test(retryAfter) ? t.seconds(retryAfter) : retryAfter)
  }
  return reason || t.failure
}

type Panel = { state: UpdateState; actions: ReturnType<typeof updateSession> }

export function UpdateSettings({ bridge }: { bridge: UpdateBridge }) {
  const [panel, setPanel] = React.useState<Panel>()
  React.useEffect(() => {
    const actions = updateSession(bridge, state => setPanel({ state, actions }))
    void actions.start()
    return actions.dispose
  }, [bridge])
  return panel ? <UpdatePanel {...panel} /> : <p role="status">{copy.loading}</p>
}

export function UpdatePanel({ state, actions }: Panel) {
  const { snapshot, pending, failure, confirming } = state
  if (failure === 'disconnected') return <div className="settings-card settings-card-heading">
    <p role="alert">{t.disconnected}</p>
    <Button type="button" variant="soft" onClick={actions.start}>{copy.retry}</Button>
  </div>
  if (!snapshot) return <p role="status">{copy.loading}</p>

  const { phase, current, notes } = snapshot
  const busy = !canCheck(snapshot)
  const disabled = pending || phase === 'installing'
  const version = ['idle', 'checking', 'current', 'unpublished', 'error'].includes(phase) ? undefined : snapshot.version
  return <section className="settings-card update-settings" aria-label={t.title}>
    <div className="settings-card-heading update-header">
      <div><h3>{t.current} {current}</h3>
        <p role={phase === 'error' ? 'alert' : 'status'} data-phase={phase}>{status(snapshot)}</p>
      </div>
      <Button type="button" variant="soft" disabled={pending || busy} onClick={() => actions.check(snapshot)}>
        {busy ? <LoaderCircle className="spinner" size={15} aria-hidden="true" /> : <RefreshCw size={15} aria-hidden="true" />}
        {phase === 'error' ? t.recheck : t.check}
      </Button>
    </div>
    {(version || phase === 'downloading') && <div className="settings-fields update-release">
      {version && <h3>{t.version(version)}</h3>}
      {phase === 'downloading' && <DownloadProgress {...snapshot} />}
      {version && <div>
        <h4>{t.notes}</h4>
        <p className="update-notes" tabIndex={0}>{notes?.trim() ? notes : t.noNotes}</p>
      </div>}
      {phase === 'available' && <Button type="button" disabled={pending} onClick={() => actions.download(snapshot)}>
        <Download size={15} aria-hidden="true" />{t.download}
      </Button>}
      {version && canInstall(snapshot) && <AlertDialog.Root open={confirming === snapshot}
        onOpenChange={open => actions.prompt(snapshot, open)}>
        <AlertDialog.Trigger><Button type="button" disabled={pending}>{t.install}</Button></AlertDialog.Trigger>
        <AlertDialog.Content maxWidth="440px">
          <AlertDialog.Title>{t.confirmTitle(version)}</AlertDialog.Title>
          <AlertDialog.Description size="2" mb="4">{t.confirmHint}</AlertDialog.Description>
          <div className="dialog-actions">
            <AlertDialog.Cancel><Button type="button" variant="soft" color="gray">{t.later}</Button></AlertDialog.Cancel>
            <AlertDialog.Action><Button type="button" onClick={() => actions.confirm(snapshot)}>{t.confirm}</Button></AlertDialog.Action>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Root>}
    </div>}
    {(['autoCheck', 'autoDownload'] as const).map(key => <div key={key} className="settings-card-heading">
      <div><h3>{t[key]}</h3><p>{key === 'autoCheck' ? t.schedule : t.downloadHint}</p></div>
      <Switch aria-label={t[key]} checked={snapshot[key]} disabled={disabled}
        onCheckedChange={value => actions.preference(snapshot, key, value)} />
    </div>)}
    {failure === 'preferences' && <p className="connection-error" role="alert">{t.errors.preferences}</p>}
  </section>
}
