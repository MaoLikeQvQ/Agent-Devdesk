import type { WebSource } from '@agent-devdesk/contracts'

export function visibleSources(sources: WebSource[]) {
  const items = new Map<string, WebSource>()
  for (const source of sources) {
    if (!URL.canParse(source.url)) continue
    const url = new URL(source.url)
    if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) continue
    // A search result may use %5F where the page itself uses _. Compare unreserved
    // path characters only, keeping the original link, query and fragment intact.
    const path = url.pathname.replace(/%[a-f0-9]{2}/gi, code => {
      const char = String.fromCharCode(Number.parseInt(code.slice(1), 16))
      return /[a-z0-9._~-]/i.test(char) ? char : code.toUpperCase()
    })
    const id = url.origin + path + url.search + url.hash
    if (!items.has(id)) items.set(id, source)
  }
  return Array.from(items.values())
}
