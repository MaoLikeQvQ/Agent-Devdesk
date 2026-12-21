import { createHighlighterCore } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import { bundledLanguages, type BundledLanguage } from 'shiki/langs'
import { bundledThemes } from 'shiki/themes'

// 桌面 CSP 不开放 WASM 编译。语法按围栏声明加载，未知语言保留原文。
const highlighter = createHighlighterCore({
  engine: createJavaScriptRegexEngine(),
  themes: [bundledThemes['github-light'], bundledThemes['github-dark']],
})

export async function highlight(source: string, language: string, dark: boolean) {
  if (!Object.hasOwn(bundledLanguages, language)) return
  const engine = await highlighter
  await engine.loadLanguage(bundledLanguages[language as BundledLanguage])
  return engine.codeToTokens(source, { lang: language, theme: dark ? 'github-dark' : 'github-light' }).tokens
}
