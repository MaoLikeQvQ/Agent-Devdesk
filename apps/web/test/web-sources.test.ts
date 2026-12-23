import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { WebSource } from '@agent-devdesk/contracts'
import { visibleSources } from '../src/features/web-access/sources'

test('source links keep the latest original URL and never conflate reserved characters or queries', () => {
  const source = (url: string): WebSource => ({ url, title: '文档', provider: 'exa-mcp', tool: 'web_search', retrievedAt: '2026-12-22' })
  const base = 'https://docs.example.org/'
  const latest = source(base + 'search_api.html')
  const kept = [latest, ...['search/api', 'search%2Fapi', 'search?x=_', 'search?x=%5F', 'search#usage', 'search#overview'].map(p => source(base + p))]
  assert.deepEqual(visibleSources([...kept, source(base + 'search%5fapi.html'), source(base + 'search%2fapi'),
    source('file:///tmp/anything'), source('https://user:password@docs.example.org/'), source('invalid')]), kept)
})
