import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { MediaDownload, netscapeCookies, checksumFor, isMediaSite, isStreamUrl } from '../src/main/engine/media-download.js'

const ctx = (dir, extra = {}) => ({
  settings: { connections: 4, speedLimit: 0 },
  mediaTools: { ytdlp: 'yt-dlp', ffmpeg: null, binDir: path.join(dir, 'bin') },
  resolveDir: () => dir,
  ...extra
})

/** A stand-in for the yt-dlp process: prints the given lines, then exits. */
function fakeSpawn (lines, code, seen = {}) {
  return (bin, args) => {
    seen.args = args
    const proc = new EventEmitter()
    proc.stdout = new PassThrough()
    proc.stderr = new PassThrough()
    setImmediate(() => {
      for (const l of lines) proc.stdout.write(l + '\n')
      setImmediate(() => proc.emit('close', code))
    })
    return proc
  }
}

const withDir = async (fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'osdm-media-'))
  try { await fn(dir) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

test('recognises video sites and stream addresses', () => {
  assert.ok(isMediaSite('https://www.youtube.com/watch?v=x'))
  assert.ok(!isMediaSite('https://notyoutube.com/x'))
  assert.ok(isStreamUrl('https://a.test/live/index.m3u8?token=1'))
  assert.ok(!isStreamUrl('nonsense'))
})

test('writes cookie files and reads published checksums', () => {
  const text = netscapeCookies([{ domain: 'a.test', path: '/', secure: true, name: 'n', value: 'v', expires: 5, hostOnly: false }])
  assert.match(text, /\.a\.test\tTRUE\t\/\tTRUE\t5\tn\tv/)
  const hash = 'a'.repeat(64)
  assert.equal(checksumFor(`${hash}  yt-dlp.exe\n`, 'yt-dlp.exe'), hash)
  assert.equal(checksumFor(`${hash}  other.exe\n`, 'yt-dlp.exe'), null)
})

test('builds safe arguments: values cannot become options and the address comes last', () => {
  const item = { url: '--exec=calc', referer: '-x', media: { quality: '720', subtitles: true }, headers: {} }
  const args = new MediaDownload(item, ctx('.')).buildArgs('out')
  assert.deepEqual(args.slice(-2), ['--', '--exec=calc'])
  assert.ok(args.includes('--referer=-x'))
  assert.ok(args.includes('b[height<=720]/b'))
  assert.ok(args.includes('--write-subs'))
})

test('follows progress output to completion and removes the cookie file', () => withDir(async (dir) => {
  const file = path.join(dir, 'clip.mp4')
  fs.writeFileSync(file, 'video')
  const seen = {}
  const item = { id: 'm1', url: 'https://a.test/v', media: {}, cookieJar: [{ domain: 'a.test', name: 'n', value: 'v' }] }
  const task = new MediaDownload(item, ctx(dir, { spawn: fakeSpawn(['OSDMP 50 100 NA 10', `OSDMF ${file}`], 0, seen) }))
  let done = false
  task.on('done', () => { done = true })
  await task.start()
  assert.ok(done)
  assert.equal(item.status, 'completed')
  assert.equal(item.filename, 'clip.mp4')
  assert.equal(item.size, 5)
  const cookie = seen.args.find((a) => a.startsWith('--cookies=')).slice('--cookies='.length)
  await new Promise((r) => setTimeout(r, 100))
  assert.ok(!fs.existsSync(cookie))
}))

test('reports the error and marks network failures as worth retrying', () => withDir(async (dir) => {
  const item = { id: 'm2', url: 'https://a.test/v' }
  const task = new MediaDownload(item, ctx(dir, { spawn: fakeSpawn(['ERROR: connection reset'], 1) }))
  let failed = null
  task.on('failed', (e) => { failed = e })
  await task.start()
  assert.equal(item.status, 'error')
  assert.equal(item.retryable, true)
  assert.equal(failed.message, 'connection reset')
}))

test('fails clearly when yt-dlp is missing', async () => {
  const item = { id: 'm3', url: 'https://a.test/v' }
  const task = new MediaDownload(item, ctx('.', { mediaTools: { ytdlp: null } }))
  task.on('failed', () => {})
  await task.start()
  assert.match(item.error, /not installed/)
})
