import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { sanitizeFilename, expandBatchPattern } from '../src/main/engine/util.js'
import { httpRequest } from '../src/main/engine/http-client.js'

test('file names lose direction-override characters', () => {
  assert.equal(sanitizeFilename('invoice‮fdp.exe'), 'invoicefdp.exe')
})

test('batch patterns stay bounded even when combined', () => {
  assert.equal(expandBatchPattern('http://x/[1-3].bin').length, 3)
  const many = expandBatchPattern('http://x/[1-9999]/[1-9999].bin')
  assert.ok(many.length <= 5000, 'got ' + many.length)
})

test('cookies and logins are not sent to another host after a redirect', async () => {
  const seen = []
  const b = http.createServer((req, res) => { seen.push(req.headers); res.end('ok') })
  await new Promise((r) => b.listen(0, '127.0.0.1', r))
  const a = http.createServer((req, res) => {
    res.writeHead(302, { Location: `http://localhost:${b.address().port}/x` })
    res.end()
  })
  await new Promise((r) => a.listen(0, '127.0.0.1', r))
  try {
    const { res } = await httpRequest(`http://127.0.0.1:${a.address().port}/start`, { headers: { Cookie: 'sid=1', Authorization: 'Bearer t' } })
    res.resume()
    assert.equal(seen.length, 1)
    assert.equal(seen[0].cookie, undefined)
    assert.equal(seen[0].authorization, undefined)
  } finally { a.close(); b.close() }
})
