import assert from 'node:assert/strict'
import { test } from 'node:test'
import { selectedMask, privacyFile, privacyRequest, previewSource } from '../src/features/session/privacy-preview'

test('导入 UTF-8 配置只传正文和来源，不带文件名；禁止二进制、非法编码和超长输入', async () => {
  const file = new File(['APP_PORT=3000\n未知=示例'], '.env.production')
  assert.deepEqual(await privacyFile(file), { text: await file.text(), source: 'env' })
  assert.equal(previewSource('  export SESSION_KEY="example"\nOTHER_VALUE=1'), 'env')
  assert.equal(previewSource('用中文 review these changes'), 'chat')
  assert.equal(previewSource('DATABASE_URL=example'), 'env')
  assert.equal(previewSource('请检查配置\nDATABASE_URL=example'), 'chat')
  for (const invalid of [
    new File(['%PDF-1.7'], 'report.pdf'), new File(['a\0b'], 'text.txt'),
    new File([new Uint8Array([255])], 'corrupt.txt'), new File(['a'.repeat(32001)], 'too-big.txt'),
  ]) await assert.rejects(privacyFile(invalid))
})

test('旧版未分组和新版工程的分析、还原及取消不传正文，绑定原始会话', async t => {
  const requests: [string, RequestInit][] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push([url, init])
    return Response.json({ ok: true })
  })
  for (const scope of [{ projectId: null, sessionId: 'one' }, { projectId: 'project', runtimeId: 'engine', sessionId: 'two' }]) {
    const { signal } = new AbortController()
    for (const action of ['analyze', 'restore', 'cancel'] as const) {
      await privacyRequest(action, { scope, decisionId: 'one-use' }, signal)
      const [url, init] = requests.at(-1)!
      assert.equal(url, '/api/privacy/' + action)
      assert.equal(init.method, 'POST')
      assert.equal(init.redirect, 'error')
      assert.equal(init.signal, signal)
      assert.deepEqual(JSON.parse(String(init.body)), { scope, decisionId: 'one-use' })
    }
  }
})

test('手动隐藏只接受副本中的真实文本，不允许切分标记、代理对或超限内容', () => {
  const text = '📎 代号 Moon [[PERSON_xyz]] [已隐藏]'
  assert.equal(selectedMask(text, 3, 10), '代号 Moon')
  assert.equal(selectedMask('abc\r\nxyz', 0, 7), 'abc\r\nxyz')
  for (const [start, end] of [[0, 1], [2, 3], [3, 3], [5, 12], [13, 18], [22, 28], [27, 29]]) {
    assert.equal(selectedMask(text, start, end), undefined)
  }
  assert.equal(selectedMask('x'.repeat(241), 0, 241), undefined)
  assert.equal(selectedMask('x'.repeat(240), 0, 240)?.length, 240)
})
