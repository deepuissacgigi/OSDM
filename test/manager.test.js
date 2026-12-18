import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DownloadManager } from '../src/main/engine/manager.js'

const DATA = crypto.randomBytes(2 * 1024 * 1024)

test('queue respects max concurrent, categorises, persists and finishes', { timeout: 30000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'osdm-mgr-'))
  const server = http.createServer((req, res) => {
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '')
    const start = range ? Number(range[1]) : 0
    const end = range && range[2] ? Number(range[2]) : DATA.length - 1
    res.writeHead(range ? 206 : 200, { 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${DATA.length}` })
    // trickle so several are "active" at once
    let off = start
    const tick = () => {
      if (res.destroyed) return
      if (off > end) return res.end()
      const next = Math.min(end + 1, off + 256 * 1024)
      res.write(DATA.subarray(off, next))
      off = next
      setTimeout(tick, 15)
    }
    tick()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  const mgr = new DownloadManager({ dataDir: path.join(tmp, 'data'), defaultDownloadDir: path.join(tmp, 'dl') })
  mgr.load()
  mgr.settings.maxConcurrent = 2
  let maxSeen = 0
  mgr.on('state', () => { maxSeen = Math.max(maxSeen, mgr.activeCount()) })
  mgr.startLoops()

  const done = new Promise((resolve) => mgr.on('queue-finished', resolve))
  const { added, duplicates } = mgr.add({ urls: `${base}/f[1-4].zip\n${base}/song.mp3` })
  assert.equal(added.length, 5)
  assert.equal(duplicates.length, 0)
  assert.equal(mgr.add({ urls: `${base}/f1.zip` }).duplicates.length, 1)
  await done

  assert.ok(maxSeen <= 2, 'max active ' + maxSeen)
  for (const item of mgr.items) {
    assert.equal(item.status, 'completed', item.filename + ' ' + item.error)
    assert.ok(fs.readFileSync(item.path).equals(DATA))
  }
  assert.ok(mgr.items.find((i) => i.filename === 'song.mp3').path.includes(path.join('dl', 'Music')))
  assert.ok(mgr.items.find((i) => i.filename === 'f1.zip').path.includes(path.join('dl', 'Compressed')))

  await mgr.shutdown()
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'downloads.json'), 'utf8'))
  assert.equal(saved.length, 5)
  assert.ok(!JSON.stringify(saved).includes('_busy'))
  server.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('scheduler window including overnight ranges', () => {
  const mgr = new DownloadManager({ dataDir: os.tmpdir(), defaultDownloadDir: os.tmpdir() })
  mgr.settings.scheduler = { enabled: true, start: '23:00', stop: '06:00', days: [1] } // Monday night
  const at = (d, h, m = 0) => new Date(2026, 11, 13 + d, h, m) // 2026-12-14 is a Monday (d=1)
  assert.equal(mgr.inScheduleWindow(at(1, 23, 30)), true)
  assert.equal(mgr.inScheduleWindow(at(2, 5, 59)), true) // Tuesday early morning, started Monday
  assert.equal(mgr.inScheduleWindow(at(2, 6, 0)), false)
  assert.equal(mgr.inScheduleWindow(at(1, 12, 0)), false)
  assert.equal(mgr.inScheduleWindow(at(2, 23, 30)), false) // Tuesday not enabled
})

test('site rules set connections, limit and folder for matching hosts', () => {
  const mgr = new DownloadManager({ dataDir: os.tmpdir(), defaultDownloadDir: os.tmpdir() })
  mgr.settings.siteRules = [
    { host: 'example.com', connections: 2, speedLimit: 100 * 1024, dir: 'D:\\Ex' },
    { host: 'cdn.example.com', connections: 16 }
  ]
  const a = mgr.buildItem({ kind: 'url', value: 'https://files.example.com/a.zip' }, {})
  assert.equal(a.connections, 2)
  assert.equal(a.speedLimit, 100 * 1024)
  assert.equal(a.dir, 'D:\\Ex')
  const b = mgr.buildItem({ kind: 'url', value: 'https://cdn.example.com/b.zip' }, {})
  assert.equal(b.connections, 16, 'most specific rule wins')
  const c = mgr.buildItem({ kind: 'url', value: 'https://notexample.com/c.zip' }, {})
  assert.equal(c.connections, null)
  const d = mgr.buildItem({ kind: 'url', value: 'https://example.com/d.zip' }, { connections: 5 })
  assert.equal(d.connections, 5, 'explicit choice beats the rule')
})

test('auto-retry requeues only retryable failures, with a limit', () => {
  const mgr = new DownloadManager({ dataDir: os.tmpdir(), defaultDownloadDir: os.tmpdir() })
  mgr.settings.autoRetryMax = 2
  mgr.pump = () => {}
  mgr.items = [
    { id: 'net', status: 'error', retryable: true, failedAt: Date.now() },
    { id: '404', status: 'error', retryable: false, failedAt: Date.now() },
    { id: 'old', status: 'error', retryable: true, failedAt: Date.now() - 10 * 60000 }
  ]
  assert.equal(mgr.retryFailed(false), 1, 'only the one that waited long enough')
  assert.equal(mgr.get('old').status, 'queued')
  assert.equal(mgr.retryFailed(true), 1, 'network back: retry now')
  assert.equal(mgr.get('net').status, 'queued')
  assert.equal(mgr.get('404').status, 'error')
  const net = mgr.get('net')
  net.status = 'error'
  mgr.retryFailed(true)
  net.status = 'error'
  assert.equal(mgr.retryFailed(true), 0, 'gives up after autoRetryMax attempts')
})

test('drag and drop reorders the queue; rename checks names', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'osdm-mgr-'))
  const mgr = new DownloadManager({ dataDir: dir, defaultDownloadDir: dir })
  mgr.pump = () => {}
  mgr.items = ['a', 'b', 'c', 'd'].map((id, n) => ({ id, order: n + 1, status: 'paused', type: 'http', filename: id + '.bin' }))
  mgr.moveTo(['d', 'a'], 'c')
  assert.deepEqual([...mgr.items].sort((x, y) => x.order - y.order).map((i) => i.id), ['b', 'a', 'd', 'c'])
  mgr.moveTo(['b'], 'c', true)
  assert.deepEqual([...mgr.items].sort((x, y) => x.order - y.order).map((i) => i.id), ['a', 'd', 'c', 'b'])

  fs.writeFileSync(path.join(dir, 'done.txt'), 'x')
  fs.writeFileSync(path.join(dir, 'taken.txt'), 'y')
  mgr.items.push({ id: 'f', order: 9, status: 'completed', type: 'http', filename: 'done.txt', path: path.join(dir, 'done.txt') })
  assert.equal(await mgr.rename('f', 'taken.txt'), 'A file with that name already exists')
  assert.equal(await mgr.rename('f', 'report:final?.txt'), null)
  const f = mgr.get('f')
  assert.ok(fs.existsSync(f.path), 'file moved on disk')
  assert.ok(!/[:?]/.test(path.basename(f.path)), 'unsafe characters removed')
  assert.equal(await mgr.rename('a', 'new-name.bin'), null)
  assert.equal(mgr.get('a').filename, 'new-name.bin')
  mgr.items.push({ id: 't', order: 10, status: 'seeding', type: 'torrent', filename: 'x' })
  assert.match(await mgr.rename('t', 'y'), /Torrents/)
})

test('moving finished downloads to another folder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'osdm-mgr-'))
  const to = path.join(dir, 'sorted')
  const mgr = new DownloadManager({ dataDir: dir, defaultDownloadDir: dir })
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a')
  fs.mkdirSync(to)
  fs.writeFileSync(path.join(to, 'a.txt'), 'already here')
  mgr.items = [
    { id: 'a', order: 1, status: 'completed', type: 'http', filename: 'a.txt', path: path.join(dir, 'a.txt') },
    { id: 'b', order: 2, status: 'queued', type: 'http', filename: 'b.bin' },
    { id: 'c', order: 3, status: 'seeding', type: 'torrent', filename: 'c' }
  ]
  const r = await mgr.relocate(['a', 'b', 'c'], to)
  assert.deepEqual([r.moved, r.skipped, r.errors.length], [2, 1, 0])
  assert.equal(mgr.get('a').path, path.join(to, 'a (1).txt'))
  assert.equal(fs.readFileSync(path.join(to, 'a (1).txt'), 'utf8'), 'a')
  assert.equal(mgr.get('b').dir, to)
})
