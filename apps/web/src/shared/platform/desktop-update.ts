import { invoke, isTauri } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { getCurrentWindow } from '@tauri-apps/api/window'

export type UpdatePreferences = { autoCheck: boolean; autoDownload: boolean }
export type UpdateSnapshot = UpdatePreferences & {
  revision: number
  current: string
  phase: 'idle' | 'checking' | 'unpublished' | 'current' | 'available' | 'downloading' | 'verifying' | 'ready' | 'installing' | 'error' | 'deferred'
  version?: string
  notes?: string
  downloaded: number
  total?: number
  candidate?: string
  error?: 'network' | 'limited' | 'manifest' | 'download' | 'signature' | 'package' | 'unsupported' | 'key' | 'busy' | 'unknown' | 'stop' | 'install' | 'restore' | 'location' | 'space' | 'preferences'
  retryAfter?: string
}

// No HTTP fallback. Only the top-level main webview gets update controls.
export function desktopUpdates() {
  if (!isTauri() || typeof window === 'undefined' || window.top !== window) return
  try {
    if (getCurrentWindow().label !== 'main' || getCurrentWebview().label !== 'main') return
  } catch {
    return
  }
  return {
    subscribe: (receive: (snapshot: UpdateSnapshot) => void) =>
      listen<UpdateSnapshot>('desktop-update', event => receive(event.payload)),
    status: () => invoke<UpdateSnapshot>('update_status'),
    preferences: (preferences: UpdatePreferences) => invoke<UpdateSnapshot>('update_preferences', preferences),
    check: () => invoke<UpdateSnapshot>('update_check'),
    download: (revision: number) => invoke<UpdateSnapshot>('update_download', { revision }),
    install: (candidate: string) => invoke<UpdateSnapshot>('update_install', { candidate }),
  }
}

export type UpdateBridge = NonNullable<ReturnType<typeof desktopUpdates>>
