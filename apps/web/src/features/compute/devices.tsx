import { Button, TextField } from '@radix-ui/themes'
import { useState } from 'react'
import { date } from '../../shared/i18n/zh-CN'
import { Field, Modal } from '../../shared/ui/ui'
import { computeCopy as t } from './zh-CN'
import type { Actions } from './resources'

export function Devices({ state, run, pending }: Actions) {
  const transport = state.transport
  const [address, setAddress] = useState('')
  const [revoking, setRevoking] = useState<string>()
  const selected = transport.peers.find(peer => peer.id === revoking)
  const paired = new Set([...transport.peers, ...transport.pending].map(peer => peer.id))
  const nearby = transport.discovered.filter(device => !paired.has(device.id))
  return <>
    {!transport.enabled && <p className="compute-notice">{t.connectFirst}</p>}
    {transport.pending.map(device => {
      const expired = device.expiresAt <= Date.now()
      return <div className="settings-card" key={device.id}>
        <div className="settings-card-heading"><div>
          <h3>{device.incoming ? t.incoming : t.outgoing} · {device.name}</h3>
          <p>{device.address} · {expired ? t.expired : t.expires(date(new Date(device.expiresAt).toISOString()))}</p>
        </div></div>
        <div className="settings-fields">
          <strong className="compute-code">{device.code}</strong>
          <p>{t.checkCode}</p>
          <div className="settings-secondary-actions">
            <Button disabled={expired || !!pending || device.confirmed}
              onClick={() => run({ action: 'confirm', peerId: device.id })}>{device.confirmed ? t.waiting : t.confirm}</Button>
            <Button variant="soft" disabled={!!pending} onClick={() => run({ action: 'reject', peerId: device.id })}>
              {device.incoming ? t.reject : t.cancel}
            </Button>
          </div>
        </div>
      </div>
    })}
    {transport.enabled && <div className="settings-card">
      <div className="settings-card-heading"><div><h3>{t.discover}</h3>
        {transport.addresses.length > 0 && <p>{t.address} · {transport.addresses.join(' · ')}</p>}
      </div></div>
      {nearby.map(peer => <div className="compute-row" key={peer.id}>
        <span>{peer.name}<small>{peer.address}</small></span>
        <Button variant="soft" size="1" disabled={!!pending} onClick={() => run({ action: 'pair', address: peer.address })}>{t.sendPair}</Button>
      </div>)}
      {!nearby.length && <p className="compute-empty">{t.noneNearby}</p>}
      <form className="settings-fields compute-pair" onSubmit={event => {
        event.preventDefault()
        if (!pending && address.trim()) run({ action: 'pair', address: address.trim() }, () => setAddress(''))
      }}>
        <Field label={t.manualPair}><TextField.Root maxLength={256} value={address} placeholder={t.addressHint}
          disabled={!!pending} onChange={event => setAddress(event.target.value)} /></Field>
        <Button type="submit" disabled={!!pending || !address.trim()}>{t.sendPair}</Button>
      </form>
    </div>}
    <div className="settings-card">
      <div className="settings-card-heading"><div><h3>{t.paired}</h3></div></div>
      {!transport.peers.length && <p className="compute-empty">{t.emptyPeers}</p>}
      {transport.peers.map(peer => <div className="compute-row" key={peer.id}>
        <span>{peer.name} · {peer.online ? t.online : t.offline}<small>{peer.address}</small></span>
        <Button size="1" variant="soft" color="red" disabled={!!pending} onClick={() => setRevoking(peer.id)}>{t.revoke}</Button>
      </div>)}
    </div>
    {selected && <Modal title={t.revokeTitle(selected.name)} onClose={() => setRevoking(undefined)}>
      <p>{t.revokeBody}</p>
      <div className="compute-actions">
        <Button variant="soft" onClick={() => setRevoking(undefined)}>{t.cancel}</Button>
        <Button color="red" disabled={!!pending} onClick={() => {
          setRevoking(undefined)
          run({ action: 'revoke', peerId: selected.id })
        }}>{t.revoke}</Button>
      </div>
    </Modal>}
  </>
}
