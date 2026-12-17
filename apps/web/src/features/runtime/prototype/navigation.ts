// Only short navigation identifiers may follow a preview into another window.
export function previewFragment(view: unknown): string | undefined {
  if (!view || typeof view !== 'object' || Object.getPrototypeOf(view) !== Object.prototype) return
  const entries = Object.entries(view)
  if (entries.length > 8) return
  for (const [key, value] of entries) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(key) || typeof value !== 'string' ||
        !/^[\p{L}\p{N}_.:-]{1,80}$/u.test(value)) return
  }
  return entries.length ? '#' + encodeURIComponent(JSON.stringify(view)) : ''
}
