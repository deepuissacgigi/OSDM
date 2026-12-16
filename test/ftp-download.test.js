import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import FtpSrv from 'ftp-srv'
import { FtpDownload } from '../src/main/engine/ftp-download.js'
import { TokenBucket } from '../src/main/engine/throttle.js'

const DATA = crypto.randomBytes(6 * 1024 * 1024 + 777)
const SHA = crypto.createHash('sha256').update(DATA).digest('hex')
let server
let tmp
let base
const PORT = 21000 + Math.floor(Math.random() * 1000)

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'osdm-ftp-'))
  const root = path.join(tmp, 'root')
  fs.mkdirSync(path.join(root, 'pub'), { recursive: true })
  fs.writeFileSync(path.join(root, 'pub', 'big file.bin'), DATA)
  server = new FtpSrv({ url: `ftp://127.0.0.1:${PORT}`, pasv_url: '127.0.0.1', pasv_min: PORT + 1, pasv_max: PORT + 200, anonymous: true, greeting: 'test', log: { info () {}, debug () {}, trace () {}, warn () {}, error () {}, child () { return this } } })
  server.on('login', ({ username, password }, resolve, reject) => {
    if (username === 'anonymous' || (username === 'bob' && password === 'secret')) resolve({ root })
    else reject(new Error('bad login'))
  })
  await server.listen()
  base = `ftp://127.0.0.1:${PORT}`
})

after(async () => {
  await server.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

function ctx (dir, settings = {}) {
  return {
    settings: { connections: 4, maxRetries: 2, timeoutSec: 10, ...settings },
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

const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')

test('multi-connection FTP download with login and checksum', { timeout: 30000 }, async () => {
  const item = { id: 'f1', url: `ftp://bob:secret@127.0.0.1:${PORT}/pub/big%20file.bin`, downloaded: 0, checksum: { algo: 'sha256', value: SHA } }
  const r = await run(new FtpDownload(item, ctx(path.join(tmp, 'a'))))
  assert.equal(r, 'done', item.error)
  assert.equal(item.filename, 'big file.bin')
  assert.equal(item.size, DATA.length)
  assert.equal(sha(item.path), SHA)
})

test('FTP pause and resume', { timeout: 30000 }, async () => {
  const item = { id: 'f2', url: `${base}/pub/big%20file.bin`, downloaded: 0, speedLimit: 2 * 1024 * 1024 }
  const c = ctx(path.join(tmp, 'b'))
  const dl = new FtpDownload(item, c)
  const p = run(dl)
  await new Promise((resolve) => setTimeout(resolve, 1200))
  dl.pause()
  assert.equal(await p, 'stopped')
  assert.ok(item.downloaded > 0 && item.downloaded < DATA.length, 'partial ' + item.downloaded)
  item.speedLimit = 0
  const r = await run(new FtpDownload(item, c))
  assert.equal(r, 'done', item.error)
  assert.equal(sha(item.path), SHA)
})

test('FTP wrong password fails without endless retries', { timeout: 30000 }, async () => {
  const item = { id: 'f3', url: `ftp://bob:nope@127.0.0.1:${PORT}/pub/big%20file.bin`, downloaded: 0 }
  const r = await run(new FtpDownload(item, ctx(path.join(tmp, 'c'))))
  assert.match(r, /^failed/)
})
