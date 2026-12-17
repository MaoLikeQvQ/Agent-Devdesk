import { invoke, isTauri } from '@tauri-apps/api/core'
import { getCurrentWebview, type DragDropEvent } from '@tauri-apps/api/webview'
import { getCurrentWindow, PhysicalPosition } from '@tauri-apps/api/window'

export type Connection = { url: string; token: string }

// Tauri owns the entire drag. AppKit can miss a quick press and release, so only
// correct a stationary window once, after mouseup, never during pointer movement.
export function watchWindowDrag() {
  if (!desktop.macOS) return
  const win = getCurrentWindow()
  let gesture: { down: MouseEvent; origin: Promise<PhysicalPosition>; scale: number } | undefined
  const cancel = () => { gesture = undefined }

  function start(down: MouseEvent) {
    cancel()
    if (down.button !== 0 || down.detail !== 1 || down.ctrlKey || !(down.target instanceof Element)) return
    if (!down.target.closest('[data-tauri-drag-region]') || down.target.closest('button, a, input, textarea, select, [role="button"]')) return
    const origin = win.outerPosition()
    gesture = { down, origin, scale: window.devicePixelRatio }
    origin.catch(error => {
      if (gesture?.origin === origin) cancel()
      console.error(error)
    })
  }

  async function finish(up: MouseEvent) {
    const active = gesture
    if (!active || up.button !== 0) return
    const { down, origin, scale } = active
    try {
      // The injected Tauri listener prevents default only on an eligible drag press.
      if (!down.defaultPrevented || up.timeStamp - down.timeStamp > 200) return
      const dx = up.screenX - down.screenX
      const dy = up.screenY - down.screenY
      if (Math.hypot(dx, dy) < 4 || window.devicePixelRatio !== scale) return
      const [initial, current, fullscreen] = await Promise.all([origin, win.outerPosition(), win.isFullscreen()])
      if (gesture !== active || fullscreen || current.x !== initial.x || current.y !== initial.y) return
      await win.setPosition(new PhysicalPosition(initial.x + Math.round(dx * scale), initial.y + Math.round(dy * scale)))
    } catch (error) {
      console.error(error)
    } finally {
      if (gesture === active) cancel()
    }
  }

  window.addEventListener('mousedown', start, true)
  window.addEventListener('mouseup', finish, true)
  window.addEventListener('blur', cancel)
  return () => {
    cancel()
    window.removeEventListener('mousedown', start, true)
    window.removeEventListener('mouseup', finish, true)
    window.removeEventListener('blur', cancel)
  }
}

export const desktop = {
  available: isTauri,
  macOS: isTauri() && navigator.platform.startsWith('Mac'),
  // Tauri handles dragging and double-click zoom, skipping nested interactive controls.
  dragRegion: isTauri() ? 'deep' : undefined,
  connection: () => invoke<Connection>('connection'),
  readDroppedFile: (path: string) => invoke<ArrayBuffer>('read_dropped_file', { path }),
  onFolderDrop: (handle: (payload: DragDropEvent) => void) => getCurrentWebview().onDragDropEvent((event) => handle(event.payload)),
  pickDirectory: () => isTauri() ? invoke<string | null>('pick_directory') : Promise.resolve(null),
}
