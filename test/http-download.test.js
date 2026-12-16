import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { HttpDownload } from '../src/main/engine/http-download.js'
import { TokenBucket } from '../src/main/engine/throttle.js'
import { expandBatchPattern, filenameFromDisposition, sanitizeFilename } from '../src/main/engine/util.js'

const DATA = crypto.randomBytes(5 * 1024 * 1024 + 123)
const SHA = crypto.createHash('sha256').update(DATA).digest('hex')
let server
let base
let tmp
let rangeRequests = 0

function sendSlow (res, buf, delay = 0) {
  if (!delay) return res.end(buf)
  let off = 0
  const tick = () => {
    if (res.destroyed) return
    if (off >= buf.length) return res.end()
    res.write(buf.subarray(off, off + 64 * 1024))
    off += 64 * 1024
    setTimeout(tick, delay)
  }
  tick()
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'osdm-test-'))
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    const slow = Number(u.searchParams.get('slow') || 0)
    if (u.pathname === '/redirect') {
      res.writeHead(302, { Location: '/ranged/file.bin' })
      return res.end()
    }
    if (u.pathname === '/404') {
      res.writeHead(404)
      return res.end('nope')
    }
    if (u.pathname === '/norange') {
      res.writeHead(200, { 'Content-Length': DATA.length, 'Content-Disposition': 'attachment; filename="plain name.bin"' })
      return sendSlow(res, DATA, slow)
    }
    if (u.pathname === '/chunked') {
      res.writeHead(200, { 'Content-Type': 'application/zip' })
      return sendSlow(res, DATA, slow)
    }
    // ranged
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '')
    if (range) {
      rangeRequests++
      const start = Number(range[1])
      const end = range[2] ? Number(range[2]) : DATA.length - 1
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${DATA.length}`,
        'Content-Length': end - start + 1,
        ETag: '"abc"',
        'Content-Disposition': "attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.bin"
      })
      return sendSlow(res, DATA.subarray(start, end + 1), slow)
    }
    res.writeHead(200, { 'Content-Length': DATA.length })
    sendSlow(res, DATA, slow)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
})

after(() => {
  server.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

function makeCtx (dir, settings = {}) {
  return {
    settings: { connections: 8, maxRetries: 3, timeoutSec: 10, ...settings },
    globalLimiter: new TokenBucket(0),
    takenPaths: () => new Set(),
    resolveDir: () => dir,
    log: () => {}
  }
}

function run (dl) {
  return new Promise((resolve) => {
    dl.once('done', () => resolve('done'))
    dl.once('failed', (e) => resolve('failed:' + e.message))
    dl.once('stopped', () => resolve('stopped'))
    dl.start()
  })
}

function sha (file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

test('multi-connection ranged download with RFC 5987 name and checksum', async () => {
  const dir = path.join(tmp, 'a')
  const item = { id: 'a', url: base + '/ranged/file.bin', downloaded: 0, checksum: { algo: 'sha256', value: SHA } }
  rangeRequests = 0
  const r = await run(new HttpDownload(item, makeCtx(dir)))
  assert.equal(r, 'done')
  assert.equal(item.filename, 'résumé.bin')
  assert.equal(sha(item.path), SHA)
  assert.ok(rangeRequests >= 8, 'used several connections, got ' + rangeRequests)
})

test('follows redirects', async () => {
  const dir = path.join(tmp, 'b')
  const item = { id: 'b', url: base + '/redirect', downloaded: 0 }
  assert.equal(await run(new HttpDownload(item, makeCtx(dir))), 'done')
  assert.equal(sha(item.path), SHA)
})

test('server without range support', async () => {
  const dir = path.join(tmp, 'c')
  const item = { id: 'c', url: base + '/norange', downloaded: 0 }
  assert.equal(await run(new HttpDownload(item, makeCtx(dir))), 'done')
  assert.equal(item.filename, 'plain name.bin')
  assert.equal(item.resumable, false)
  assert.equal(sha(item.path), SHA)
})

test('unknown length (chunked) download gets mime extension', async () => {
  const dir = path.join(tmp, 'd')
  const item = { id: 'd', url: base + '/chunked', downloaded: 0 }
  assert.equal(await run(new HttpDownload(item, makeCtx(dir))), 'done')
  assert.equal(item.filename, 'chunked.zip')
  assert.equal(item.size, DATA.length)
  assert.equal(sha(item.path), SHA)
})

test('pause and resume continues where it left off', async () => {
  const dir = path.join(tmp, 'e')
  // Throttled so the pause always lands mid-download, however fast the machine is.
  const item = { id: 'e', url: base + '/ranged/file.bin?slow=20', downloaded: 0, speedLimit: 2 * 1024 * 1024 }
  const ctx = makeCtx(dir, { connections: 4 })
  const dl = new HttpDownload(item, ctx)
  const p = run(dl)
  await new Promise((resolve) => setTimeout(resolve, 600))
  dl.pause()
  assert.equal(await p, 'stopped')
  assert.equal(item.status, 'paused')
  const before = item.downloaded
  assert.ok(before > 0 && before < DATA.length, 'partial: ' + before)
  const written = item.segments.reduce((s, x) => s + (x.pos - x.start), 0)
  assert.equal(written, before)

  item.url = base + '/ranged/file.bin'
  item.speedLimit = 0
  const r = await run(new HttpDownload(item, ctx))
  assert.equal(r, 'done')
  assert.equal(sha(item.path), SHA)
})

test('404 fails fast', async () => {
  const dir = path.join(tmp, 'f')
  const item = { id: 'f', url: base + '/404', downloaded: 0 }
  const r = await run(new HttpDownload(item, makeCtx(dir)))
  assert.match(r, /^failed:.*404/)
})

test('speed limit is respected', async () => {
  const dir = path.join(tmp, 'g')
  const item = { id: 'g', url: base + '/ranged/file.bin', downloaded: 0, speedLimit: 4 * 1024 * 1024 }
  const t0 = Date.now()
  assert.equal(await run(new HttpDownload(item, makeCtx(dir))), 'done')
  const secs = (Date.now() - t0) / 1000
  assert.ok(secs > 0.9, 'took ' + secs + 's for 5MB at 4MB/s')
})

test('helpers', () => {
  assert.deepEqual(expandBatchPattern('http://x/a[01-03].jpg'), ['http://x/a01.jpg', 'http://x/a02.jpg', 'http://x/a03.jpg'])
  assert.equal(filenameFromDisposition('attachment; filename="a b.zip"'), 'a b.zip')
  assert.equal(sanitizeFilename('con'), '_con')
  assert.equal(sanitizeFilename('a:b?.txt'), 'a_b_.txt')
})

test('refuses to start when the disk is too small', async () => {
  const { ensureSpace } = await import('../src/main/engine/util.js')
  await assert.rejects(ensureSpace(os.tmpdir(), 1e18), /Not enough disk space/)
  await ensureSpace(os.tmpdir(), 1024)
})
