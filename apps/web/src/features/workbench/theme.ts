import { useState } from 'react'

type Theme = 'light' | 'dark'
const storageKey = 'agent-devdesk-theme'

function readTheme(): Theme {
  try { return localStorage.getItem(storageKey) === 'dark' ? 'dark' : 'light' }
  catch { return 'light' }
}

const initialTheme = readTheme()
document.documentElement.dataset.theme = initialTheme

export function useTheme() {
  const [theme, setTheme] = useState(initialTheme)

  function toggle() {
    const next = theme === 'dark' ? 'light' : 'dark'
    document.documentElement.dataset.theme = next
    setTheme(next)
    try { localStorage.setItem(storageKey, next) }
    catch { /* Theme switching still works when storage is disabled. */ }
  }

  return { theme, toggle }
}
