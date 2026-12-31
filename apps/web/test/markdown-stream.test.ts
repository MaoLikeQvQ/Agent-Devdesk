import assert from 'node:assert/strict'
import { test } from 'node:test'
import { advanceMarkdown, nextVisibleText, plainParagraph, type MarkdownStream } from '../src/shared/ui/markdown-stream'

test('only unambiguous streaming paragraphs bypass Markdown', () => {
  assert.equal(plainParagraph('\r\n\r\n进度 123，正在生成。  '), '进度 123，正在生成。')
  assert.equal(plainParagraph('Hello world'), 'Hello world')
  for (const text of ['    code', 'a\nb', 'www.example.com', 'a@b.com', 'a &amp; b',
    '# 标题', 'a *b*', 'a $x$', 'a `x`', 'a | b', '文字\n---', '[引用]', '<br>']) {
    assert.equal(plainParagraph(text), undefined, text)
  }
})

test('structural bursts do not generate artificial partial Markdown frames', () => {
  for (const chunk of ['第一行\n第二行', '|检查|通过|', '```typescript', '~~~mermaid']) {
    assert.equal(nextVisibleText('开头', '开头' + chunk, 5), '开头' + chunk)
  }
  assert.notEqual(nextVisibleText('开头', '开头继续生成普通文字', 5), '开头继续生成普通文字')
})

test('appending to the tail preserves prior Markdown blocks, truncation discards stale output', () => {
  const first = advanceMarkdown('## 进度\n\n正文')
  const next = advanceMarkdown(first.source + '继续', first)
  assert.equal(first.settled.length, 1)
  assert.equal(next.settled, first.settled)
  assert.equal(advanceMarkdown(next.source, next), next)
  const third = advanceMarkdown(next.source + '\n\n新段落', next)
  assert.equal(third.settled[0], first.settled[0])
  assert.equal(third.tail.text.trim(), '新段落')
  const retry = advanceMarkdown('重新生成', third)
  assert.deepEqual(retry.settled, [])
  assert.equal(retry.tail.text, '重新生成')
})

test('block boundaries keep GFM tables, nested lists, equations and fenced code intact', () => {
  const blocks = [
    '|项目|进度|\n|---|---|\n|A|完成|\n|B|开始|',
    '- 第一项\n\n  第二段\n\n- 另一项',
    '$$\na+b\n\nc+d\n$$',
    '````ts\nconst text = 1\n\n```\n\nend\n````',
    '~~~mermaid\nflowchart TD\n\nA --> B\n~~~',
  ]
  for (const block of blocks) {
    const doc = '开始\n\n' + block + '\n\n结束'
    let state: MarkdownStream | undefined
    for (let index = 1; index <= doc.length; index++) {
      state = advanceMarkdown(doc.slice(0, index), state)
      assert.equal([...state.settled, state.tail].map(item => item.text).join(''), doc.slice(0, index))
    }
    assert.equal(state?.settled.at(-1)?.text.trim(), block)
    assert.equal(state?.tail.text.trim(), '结束')
  }
})

test('growing fences stay plain until their matching delimiter arrives', () => {
  const state = advanceMarkdown('说明\n\n````mermaid\nA --> B\n```')
  assert.equal(state.openCode, 'A --> B\n```')
  assert.equal(advanceMarkdown(state.source + '`', state).openCode, undefined)
})

test('burst pacing keeps graphemes intact, flushes by deadline and replaces snapshots immediately', () => {
  const target = '开头abc👩‍💻接下来是一些中文'
  assert.equal(nextVisibleText('开头', target, 5), '开头abc👩‍💻')
  assert.equal(nextVisibleText('开头', target, 1), target)
  assert.equal(nextVisibleText('开头', '全新的一段回复', 5), '全新的一段回复')
  assert.equal(nextVisibleText('', '新'.repeat(257), 5).length, 257)
  assert.equal(nextVisibleText('旧内容', '旧内容新', 5), '旧内容新')
})
