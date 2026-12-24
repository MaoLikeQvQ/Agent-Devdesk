import type { BrowserStep } from '../../shared/api/types'
import { copy, stepLabel } from '../../shared/i18n/zh-CN'

export function parseBrowserSteps(source: string): { steps: BrowserStep[] } | { error: string } {
  let input: unknown
  try {
    input = JSON.parse(source)
  } catch {
    return { error: copy.stepsJsonError }
  }
  if (!Array.isArray(input) || !input.length || input.length > 40) return { error: copy.stepsCountError }

  const steps: BrowserStep[] = []
  for (const [index, step] of input.entries()) {
    const invalid = (reason: string) => ({ error: copy.stepError(index + 1, reason) })
    if (!step || typeof step !== 'object' || Array.isArray(step) ||
        Object.keys(step).some(key => !['kind', 'selector', 'value'].includes(key)) ||
        typeof step.kind !== 'string' || !Object.hasOwn(stepLabel, step.kind)) return invalid(copy.stepShapeError)
    const { kind, selector, value } = step
    if (selector !== undefined && (typeof selector !== 'string' || selector.length > 2000)) return invalid(copy.stepSelectorError)
    if (kind !== 'goto' && !selector?.trim()) return invalid(copy.stepSelectorError)
    if (value !== undefined && (typeof value !== 'string' || value.length > 8000)) return invalid(copy.stepValueError)
    if ((kind === 'text' || kind === 'exactText') && !value?.trim()) return invalid(copy.stepExpectedError)
    if (kind === 'goto' && value?.trim() && /^(?:[a-z][a-z\d+.-]*:|[\\/]{2})/i.test(value.trim())) return invalid(copy.stepPathError)
    steps.push(step)
  }
  return { steps }
}
