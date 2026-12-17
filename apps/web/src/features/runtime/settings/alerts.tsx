import { Button } from '@radix-ui/themes'
import { useEffect, useRef } from 'react'
import { create } from 'zustand'
import type { Snapshot } from '@agent-devdesk/contracts/engine/contracts.js'
import type { EngineProject } from '../../../engine'
import type { AlertTarget } from '../../../engine/inbox'
import { work } from '../zh-CN'

const key = 'agent-devdesk:runtime-alerts'
function initial() {
  try { return { enabled: localStorage.getItem(key) === 'on', warning:false } }
  catch { return {enabled:false, warning:true} }
}
let audio: AudioContext | undefined
const usePreferences = create(() => ({ ...initial(), working:false, sound:false,
  notifications: typeof Notification !== 'undefined' && Notification.permission === 'granted' }))
function tone() {
  if (!audio || audio.state !== 'running') return false
  const oscillator = audio.createOscillator()
  const gain = audio.createGain()
  oscillator.frequency.value = 720
  gain.gain.setValueAtTime(0.08, audio.currentTime)
  gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.22)
  oscillator.connect(gain).connect(audio.destination)
  oscillator.start()
  oscillator.stop(audio.currentTime + 0.23)
  return true
}
async function change(enabled: boolean) {
  let warning = false
  try {localStorage.setItem(key, enabled ? 'on' : 'off')} catch {warning=true}
  usePreferences.setState({ enabled, warning, working:enabled })
  if (!enabled) return
  const notifications = async () => {
    try {
      if (typeof Notification === 'undefined') return false
      if (Notification.permission === 'default') await Notification.requestPermission()
      return Notification.permission === 'granted'
    } catch {return false}
  }
  const sound = async () => {
    try {
      audio ??= new AudioContext()
      await audio.resume()
      return tone()
    } catch {return false}
  }
  const [n,s] = await Promise.all([notifications(),sound()])
  usePreferences.setState({notifications:n, sound:s, working:false})
}

export function Alerts() {
  const state = usePreferences()
  return <section>
    <div className="runtime-row">
      <Button disabled={state.working} onClick={()=>void change(!state.enabled)}>{state.enabled ? work.disable : work.enable}</Button>
      {state.enabled && (!state.notifications || !state.sound) &&
        <Button variant="soft" disabled={state.working} onClick={()=>void change(true)}>{work.retry}</Button>}
    </div>
    {state.enabled && <>
      <small>{work.notifications} · {state.notifications ? work.enabled : work.unsupported}</small>
      <small>{work.sound} · {state.sound ? work.enabled : work.unsupported}</small>
      {!state.notifications && <small>{work.permission}</small>}
    </>}
    {state.warning && <small>{work.local}</small>}
  </section>
}

export function useAlerts(project: EngineProject, snapshot: Snapshot | undefined, open: (target:AlertTarget)=>void) {
  const enabled = usePreferences(state=>state.enabled)
  const latest = useRef({snapshot, open})
  latest.current = {snapshot, open}
  const ready = !!snapshot
  useEffect(() => {
    if (!enabled || !latest.current.snapshot) return
    const notices = new Set<Notification>()
    project.enableAlerts(latest.current.snapshot, target=>{
      const state = usePreferences.getState()
      if (!state.enabled) return
      try { if (state.sound && !tone()) usePreferences.setState({sound:false}) }
      catch {usePreferences.setState({sound:false})}
      if (!state.notifications) return
      try {
        const notice = new Notification(latest.current.snapshot!.project + ' · ' + target.sessionName,
          {body:target.message.type === 'completion' ? work.completed : work.attention})
        notices.add(notice)
        notice.onclose = () => notices.delete(notice)
        notice.onclick = () => {
          if (!notices.has(notice)) return
          window.focus()
          latest.current.open(target)
          notice.close()
        }
      } catch {usePreferences.setState({notifications:false})}
    })
    return () => {
      project.disableAlerts()
      for (const notice of notices) notice.close()
      notices.clear()
    }
  },[enabled,ready,project])
}
