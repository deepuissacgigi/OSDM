import fs from 'node:fs'
import path from 'node:path'
import { Writable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { Client } from 'basic-ftp'
import { TokenBucket } from './throttle.js'
import { SpeedMeter, sleep, sanitizeFilename, uniquePath, hashFile, makeSparse, ensureSpace } from './util.js'

const MIN_SPLIT = 1024 * 1024
const SEGMENT_DONE = 'OSDM_SEGMENT_DONE'

export function isFtpUrl (s) {
  return /^ftps?:\/\//i.test(String(s || '').trim())
}

function parseFtpUrl (url, auth) {
  const u = new URL(url)
  const secure = u.protocol === 'ftps:'
  const port = Number(u.port) || (secure ? 990 : 21)
  return {
    host: u.hostname,
    port,
    user: auth?.user || (u.username ? decodeURIComponent(u.username) : 'anonymous'),
    password: auth?.user ? (auth.pass || '') : (u.password ? decodeURIComponent(u.password) : 'anonymous@'),
    // ftps:// on 990 is implicit TLS; on any other port use explicit AUTH TLS.
    secure: secure ? (port === 990 ? 'implicit' : true) : false,
    path: decodeURIComponent(u.pathname)
  }
}

/**
 * Multi-connection, resumable FTP / FTPS download.
 * Each connection asks the server to start at an offset (REST) and is closed
 * once it reaches the end of its segment. Same events as HttpDownload.
 */
export class FtpDownload extends EventEmitter {
  constructor (item, ctx) {
    super()
    this.item = item
    this.ctx = ctx
    this.meter = new SpeedMeter()
    this.limiter = new TokenBucket(item.speedLimit || 0)
    this.clients = new Map() // segment -> Client
    this.stopped = false
    this.fatal = null
    this.fh = null
    this.workers = []
  }

  get settings () { return this.ctx.settings }
  get stats () { return { speed: this.meter.speed, connections: this.clients.size } }

  setSpeedLimit (v) { this.item.speedLimit = v; this.limiter.setRate(v) }

  wantedConnections () {
    return Math.max(1, Math.min(16, this.item.connections || this.settings.connections || 8))
  }

  async connect () {
    const info = parseFtpUrl(this.item.url, this.item.auth)
    const client = new Client((this.settings.timeoutSec || 30) * 1000)
    client.ftp.verbose = false
    await client.access({
      host: info.host,
      port: info.port,
      user: info.user,
      password: info.password,
      secure: info.secure,
      secureOptions: { rejectUnauthorized: !this.settings.allowInsecure, servername: info.host }
    })
    return { client, info }
  }

  async start () {
    this.stopped = false
    this.fatal = null
    const item = this.item
    try {
      item.status = 'connecting'
      item.error = null
      this.emit('update')

      // Probe: size, modified time, and whether REST (resume) works.
      const { client, info } = await this.connect()
      let size = -1
      let modified = null
      try { size = await client.size(info.path) } catch { size = -1 }
      try { modified = (await client.lastMod(info.path))?.toISOString() || null } catch { /* optional */ }
      client.close()
      if (this.stopped) return this.finishPaused()

      const changed = item.downloaded > 0 && ((size > 0 && item.size > 0 && size !== item.size) || (item.etag && modified && item.etag !== modified))
      if (changed) {
        this.ctx.log?.(`[${item.id}] remote file changed, restarting`)
        item.segments = []
        item.downloaded = 0
      }
      item.size = size
      item.etag = modified
      item.resumable = size > 0

      if (!item.path) {
        const name = sanitizeFilename(item.filename || path.posix.basename(info.path) || 'download')
        const dir = this.ctx.resolveDir(item, name)
        await fs.promises.mkdir(dir, { recursive: true })
        let target = path.join(dir, name)
        if (this.settings.onConflict !== 'overwrite') target = uniquePath(target, this.ctx.takenPaths(item.id))
        item.path = target
        item.filename = path.basename(target)
        item.tempPath = target + '.osdm'
        this.emit('meta')
      }

      const exists = fs.existsSync(item.tempPath)
      if (!item.resumable || !exists || !item.segments?.length) {
        item.segments = []
        item.downloaded = 0
      }
      this.fh = await fs.promises.open(item.tempPath, exists && item.segments.length ? 'r+' : 'w+')
      if (size > 0) await ensureSpace(path.dirname(item.tempPath), size - item.downloaded)
      if (!item.segments.length) {
        if (item.resumable) {
          if (size > 16 * 1024 * 1024) await makeSparse(item.tempPath)
          await this.fh.truncate(size)
          const n = Math.max(1, Math.min(this.wantedConnections(), Math.floor(size / MIN_SPLIT)))
          const per = Math.ceil(size / n)
          for (let i = 0; i < n; i++) {
            const start = i * per
            const end = Math.min(size - 1, start + per - 1)
            if (start <= end) item.segments.push({ start, end, pos: start })
          }
        } else {
          item.segments = [{ start: 0, end: Number.MAX_SAFE_INTEGER, pos: 0 }]
        }
      }

      item.status = 'downloading'
      this.emit('update')
      this.fillConnections()
      while (true) {
        const n = this.workers.length
        await Promise.allSettled(this.workers)
        if (this.workers.length === n) break
      }

      if (this.fatal) throw this.fatal
      if (this.stopped) return this.finishPaused()
      if (item.size > 0 && item.segments.some((s) => s.pos <= s.end)) throw new Error('Download ended before all data was received')

      await this.fh.close()
      this.fh = null
      if (item.size <= 0) item.size = item.downloaded

      if (item.checksum?.value) {
        item.status = 'verifying'
        this.emit('update')
        const actual = await hashFile(item.tempPath, item.checksum.algo || 'sha256')
        if (actual.toLowerCase() !== item.checksum.value.trim().toLowerCase()) throw new Error(`Checksum mismatch (got ${actual})`)
      }
      let finalPath = item.path
      if (fs.existsSync(finalPath)) {
        if (this.settings.onConflict === 'overwrite') await fs.promises.rm(finalPath, { force: true })
        else finalPath = uniquePath(finalPath, this.ctx.takenPaths(item.id))
      }
      await fs.promises.rename(item.tempPath, finalPath)
      item.path = finalPath
      item.filename = path.basename(finalPath)
      item.segments = []
      item.status = 'completed'
      item.completedAt = Date.now()
      this.emit('update')
      this.emit('done')
    } catch (err) {
      await this.closeFile()
      if (this.stopped && !this.fatal) return this.finishPaused()
      this.closeAll()
      item.status = 'error'
      item.error = friendlyError(err)
      item.retryable = !err?.fatal && ![530, 550].includes(err?.code) && !/checksum|resuming/i.test(item.error)
      this.emit('update')
      this.emit('failed', err)
    }
  }

  fillConnections () {
    if (this.stopped || this.fatal) return
    const busy = () => this.item.segments.filter((s) => s._busy).length
    while (busy() < this.wantedConnections()) {
      const seg = this.nextSegment()
      if (!seg) break
      seg._busy = true
      this.workers.push(this.worker(seg))
    }
  }

  nextSegment () {
    const segs = this.item.segments
    const idle = segs.find((s) => !s._busy && s.pos <= s.end)
    if (idle) return idle
    if (!this.item.resumable) return null
    let best = null
    for (const s of segs) {
      const left = s.end - s.pos + 1
      if (s.pos <= s.end && left >= MIN_SPLIT * 2 && (!best || left > best.end - best.pos + 1)) best = s
    }
    if (!best) return null
    const mid = best.pos + Math.floor((best.end - best.pos + 1) / 2)
    const seg = { start: mid, end: best.end, pos: mid }
    best.end = mid - 1
    segs.push(seg)
    segs.sort((a, b) => a.start - b.start)
    return seg
  }

  async worker (seg) {
    seg._busy = true
    let attempt = 0
    const maxRetries = this.settings.maxRetries ?? 10
    try {
      while (!this.stopped && !this.fatal && seg.pos <= seg.end) {
        let client = null
        try {
          const conn = await this.connect()
          client = conn.client
          if (this.stopped) break
          this.clients.set(seg, client)
          await this.transfer(client, conn.info.path, seg)
          attempt = 0
          if (seg.end === Number.MAX_SAFE_INTEGER) seg.end = seg.pos - 1 // unknown size finished
        } catch (err) {
          if (err && err.message === SEGMENT_DONE) continue
          if (this.stopped || this.fatal) break
          const code = err?.code
          // 530 = not logged in, 550 = file not found/denied: retrying won't help.
          if (code === 530 || code === 550 || code === 'ENOTFOUND') { this.fatal = err; this.closeAll(); break }
          if (seg.pos > 0 && (code === 502 || code === 504 || /REST/i.test(err.message))) {
            this.fatal = new Error('This FTP server does not support resuming')
            this.closeAll()
            break
          }
          if (++attempt > maxRetries) { this.fatal = err; this.closeAll(); break }
          this.ctx.log?.(`[${this.item.id}] ftp segment ${seg.start} retry ${attempt}: ${err.message}`)
          if (!this.item.resumable) { seg.pos = 0; this.item.downloaded = 0 }
          await sleep(Math.min(30000, 1000 * 2 ** (attempt - 1)))
        } finally {
          this.clients.delete(seg)
          if (client) client.close()
        }
      }
    } finally {
      seg._busy = false
      if (!this.stopped && !this.fatal) this.fillConnections()
    }
  }

  transfer (client, remotePath, seg) {
    const self = this
    const sink = new Writable({
      highWaterMark: 256 * 1024,
      write (chunk, _enc, cb) {
        (async () => {
          if (self.stopped || self.fatal) throw new Error('stopped')
          await self.ctx.globalLimiter.take(chunk.length)
          await self.limiter.take(chunk.length)
          const room = seg.end - seg.pos + 1
          const buf = chunk.length > room ? chunk.subarray(0, room) : chunk
          if (buf.length) {
            await self.fh.write(buf, 0, buf.length, seg.pos)
            seg.pos += buf.length
            self.item.downloaded += buf.length
            self.meter.add(buf.length)
          }
          // Reached the end of our segment: abort this transfer.
          if (seg.pos > seg.end) throw new Error(SEGMENT_DONE)
        })().then(() => cb(), cb)
      }
    })
    return client.downloadTo(sink, remotePath, seg.pos).then(() => {
      if (seg.end !== Number.MAX_SAFE_INTEGER && seg.pos <= seg.end) throw new Error('Connection closed early')
    }, (err) => {
      if (seg.pos > seg.end) return // closed on purpose at segment end
      throw err
    })
  }

  closeAll () {
    for (const c of this.clients.values()) { try { c.close() } catch {} }
  }

  async closeFile () {
    if (this.fh) { try { await this.fh.close() } catch {} this.fh = null }
  }

  async finishPaused () {
    this.closeAll()
    await this.closeFile()
    if (this.item.status !== 'queued') this.item.status = 'paused'
    this.meter.reset()
    this.emit('update')
    this.emit('stopped')
  }

  pause () {
    this.stopped = true
    this.closeAll()
  }
}

function friendlyError (err) {
  const code = err?.code
  if (code === 530) return 'FTP login failed (check user name and password)'
  if (code === 550) return 'File not found or access denied on the FTP server'
  return err?.message || String(err)
}
