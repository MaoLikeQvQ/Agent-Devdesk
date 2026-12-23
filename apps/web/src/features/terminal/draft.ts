// A selected transcript is quoted verbatim. Even a line of backticks from a
// build log cannot escape the generated code fence or become a slash command.
export function appendTerminalSelection(draft: string, selection: string) {
  const text = selection.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
  if (!text.trim()) return draft
  let size = 3
  for (const run of text.matchAll(/`{3,}/g)) size = Math.max(size, run[0].length + 1)
  const fence = '`'.repeat(size)
  return draft + (draft ? '\n\n' : '') + fence + 'text\n' + text + '\n' + fence
}
