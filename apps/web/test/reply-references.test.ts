import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileReference, splitFileReferences } from '../src/shared/ui/reply-references'

const root = '/Users/开发/项目'

test('project citations resolve to a relative file and a one-based editor position', () => {
  assert.deepEqual(fileReference('./src/a.ts', root), { path: 'src/a.ts' })
  assert.deepEqual(fileReference('src/a.ts:12:3', root), { path: 'src/a.ts', line: 12, column: 3 })
  assert.deepEqual(fileReference(root + '/说明 文件.md#L14-L16', root + '/'), { path: '说明 文件.md', line: 14 })
  const encoded = encodeURI(root + '/文 档/目录.md') + '#L22'
  assert.deepEqual(fileReference(encoded, root), { path: '文 档/目录.md', line: 22 })
  for (const path of ['README.md', 'Dockerfile', 'Makefile', 'apps/web/index.test.tsx', 'src/[id]/page.vue',
    'assets/导出.PNG', '图像.jpg', 'photo.jpeg', 'image.webp', '动画.gif']) {
    assert.deepEqual(fileReference(path, root), { path })
  }
})

test('URLs, traversal, private files, malformed locations and ordinary code are not project references', () => {
  for (const input of ['https://example.org/src/a.ts', 'example.com/src/a.ts', '//example.net/index.md',
    'file://' + root + '/a.ts', 'javascript:foo.ts', 'data:text/plain,a.ts', 'a.ts?ref=foo',
    '/outside/index.ts', root + '-copy/index.ts', root + '/../other.ts', 'src/../x.ts', 'src//a.ts',
    'src/%2e%2e/a.ts', 'src/%252e%252e/a.ts', '/%ZZ.ts', 'x%00.ts', 'a\\b.ts',
    '.gitignore', '.env', '.env.local.json', 'src/.local/keys.ts', 'config/credentials.json',
    'src/.git/config.ts', 'node_modules/pkg/a.js', 'data/key.pem/x.js', 'a.ts:0', 'a.ts:9:0',
    'a.ts#L3-L2', 'a.ts#L0', 'a.ts:9007199254740992', 'a.ts:12#L3',
    'node.js', 'example.org', 'v1.2.3', 'fn()', 'parse().ts', 'Foo.bar()', 'Build', 'a.exe',
    'git diff src/main.ts', 'cat README.md', 'pnpm exec tsx tools/test.ts']) {
    assert.equal(fileReference(input, root), undefined, input)
  }
  assert.equal(fileReference('src/a.ts', ''), undefined)
})

test('plain text keeps punctuation and adjacent Chinese prose around each reference', () => {
  assert.deepEqual(splitFileReferences('文档/入门.md', root), [
    { label: '文档/入门.md', file: { path: '文档/入门.md' } },
  ])
  const text = '检查src/main.ts:12:3与README.md，见（./docs/帮助.md#L2-L8）。\n附图：assets/icon.webp.'
  assert.deepEqual(splitFileReferences(text, root), [
    '检查', { label: 'src/main.ts:12:3', file: { path: 'src/main.ts', line: 12, column: 3 } },
    '与', { label: 'README.md', file: { path: 'README.md' } }, '，见（',
    { label: './docs/帮助.md#L2-L8', file: { path: 'docs/帮助.md', line: 2 } }, '）。\n附图：',
    { label: 'assets/icon.webp', file: { path: 'assets/icon.webp' } }, '.',
  ])
})

test('a rejected URL or external file cannot become a link by dropping its prefix', () => {
  const text = '看https://example.org/登录/src/a.ts，另有/tmp/其他/src/a.ts、../src/a.ts、node.js 和 foo.ts()。'
  assert.deepEqual(splitFileReferences(text, root), [text])
  const absolute = root + '/src/组件.ts'
  assert.deepEqual(splitFileReferences('见' + absolute + '。', root), [
    '见', { label: absolute, file: { path: 'src/组件.ts' } }, '。',
  ])
})

test('oversized tokens stay intact and do not mask later files', () => {
  const prefix = 'a/'.repeat(100_000) + 'no.ts '
  assert.deepEqual(splitFileReferences(prefix + 'src/a.ts', root), [
    prefix, { label: 'src/a.ts', file: { path: 'src/a.ts' } },
  ])
})
