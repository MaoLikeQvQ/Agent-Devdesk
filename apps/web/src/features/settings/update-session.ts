import type { UpdateBridge, UpdatePreferences, UpdateSnapshot } from '../../shared/platform/desktop-update'

export type UpdateState = {
  snapshot?: UpdateSnapshot
  pending?: boolean
  confirming?: UpdateSnapshot
  failure?: 'disconnected' | 'preferences'
}

export function canCheck(snapshot: UpdateSnapshot) {
  return !['checking', 'downloading', 'verifying', 'installing'].includes(snapshot.phase)
}

export function canInstall(snapshot: UpdateSnapshot) {
  return (snapshot.phase === 'ready' || snapshot.phase === 'deferred') && !!snapshot.version && !!snapshot.candidate
}

// One session per open settings tab. The desktop owns all timers and in-flight downloads.
export function updateSession(bridge: UpdateBridge, publish: (state: UpdateState) => void) {
  let state: UpdateState = {}
  let disposed = false
  let unsubscribe: (() => void) | undefined

  function change(patch: Partial<UpdateState>) {
    if (disposed) return
    state = { ...state, ...patch }
    publish(state)
  }

  function receive(snapshot: UpdateSnapshot) {
    if (state.snapshot && snapshot.revision <= state.snapshot.revision) return
    // Any newer revision invalidates an open confirmation, even for the same version.
    change({ snapshot, confirming: undefined, failure: undefined })
  }

  async function run(command: () => Promise<UpdateSnapshot | undefined>, failure: UpdateState['failure'] = 'disconnected') {
    if (disposed || state.pending) return
    const previous = state.snapshot
    change({ pending: true, confirming: undefined, failure: undefined })
    try {
      const next = await command()
      if (next) receive(next)
    } catch {
      // Do not expose raw IPC errors or overwrite a newer desktop event with a late failure.
      if (previous === state.snapshot) change({ failure })
    } finally {
      change({ pending: false })
    }
  }

  function active(snapshot: UpdateSnapshot) {
    return !disposed && !state.pending && state.failure !== 'disconnected' && state.snapshot === snapshot
  }

  function detach() {
    const remove = unsubscribe
    unsubscribe = undefined
    if (remove) void Promise.resolve().then(remove).catch(() => {})
  }

  return {
    start: () => run(async () => {
      // Subscribe before reading so a transition during the initial read cannot be missed.
      unsubscribe ??= await bridge.subscribe(receive)
      if (disposed) {
        detach()
        return
      }
      return bridge.status()
    }),
    dispose() {
      disposed = true
      detach()
    },
    check(snapshot: UpdateSnapshot) {
      if (active(snapshot) && canCheck(snapshot)) return run(bridge.check)
    },
    download(snapshot: UpdateSnapshot) {
      if (active(snapshot) && snapshot.phase === 'available') return run(() => bridge.download(snapshot.revision))
    },
    preference(snapshot: UpdateSnapshot, key: keyof UpdatePreferences, value: boolean) {
      if (!active(snapshot) || snapshot.phase === 'installing') return
      const { autoCheck, autoDownload } = snapshot
      return run(() => bridge.preferences({ autoCheck, autoDownload, [key]: value }), 'preferences')
    },
    prompt(snapshot: UpdateSnapshot, open: boolean) {
      if (active(snapshot) && canInstall(snapshot)) change({ confirming: open ? snapshot : undefined })
    },
    confirm(snapshot: UpdateSnapshot) {
      const { candidate } = snapshot
      if (active(snapshot) && state.confirming === snapshot && candidate && canInstall(snapshot)) {
        return run(() => bridge.install(candidate))
      }
    },
  }
}
