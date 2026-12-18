import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { httpRequest, HttpError } from './http-client.js'
import { TokenBucket } from './throttle.js'
import {
  SpeedMeter, sleep, sanitizeFilename, filenameFromDisposition, filenameFromUrl,
  extForMime, uniquePath, hashFile, makeSparse, ensureSpace
} from './util.js'

const MIN_SPLIT = 512 * 1024 // never create a segment smaller than this
const FLUSH_AT = 256 * 1024 // buffered bytes per connection before writing

/**
 * A multi-connection, resumable HTTP(S) download.
 *
 * The persisted `item` is mutated in place so the manager can save it at any
 * time and resume later. Segments are byte ranges [start, end] (inclusive)
 * with `pos` being the next byte to write.
 */
export class HttpDownload extends EventEmitter {
  constructor (item, ctx) {
    super()
    this.item = item
    this.ctx = ctx
    this.meter = new SpeedMeter()
    this.limiter = new TokenBucket(item.speedLimit || 0)
    this.active = new Map() // segment -> { req, res }
    this.stopped = false
    this.fh = null
    this.fatal = null
  }

  get settings () { return this.ctx.settings }

  get stats () {
    return { speed: this.meter.speed, connections: this.active.size }
  }

  setSpeedLimit (bytesPerSec) {
    this.item.speedLimit = bytesPerSec
    this.limiter.setRate(bytesPerSec)
  }

  requestOptions (extraHeaders = {}) {
    const item = this.item
    const headers = { ...(item.headers || {}), ...extraHeaders }
    if (item.referer) headers.Referer = item.referer
    if (item.cookies) headers.Cookie = item.cookies
    if (item.userAgent || this.settings.userAgent) headers['User-Agent'] = item.userAgent || this.settings.userAgent
    if (item.auth && item.auth.user) {
      headers.Authorization = 'Basic ' + Buffer.from(`${item.auth.user}:${item.auth.pass || ''}`).toString('base64')
    }
    return {
      headers,
      timeout: (this.settings.timeoutSec || 30) * 1000,
      proxy: this.settings.proxyEnabled ? this.settings.proxy : null,
      insecure: !!this.settings.allowInsecure
    }
  }

  async start () {
    this.stopped = false
    this.fatal = null
    const item = this.item
    try {
      item.status = 'connecting'
      item.error = null
      this.emit('update')

      // 1. Probe. The probe response becomes the first connection's stream.
      let firstStart = 0
      if (item.resumable && item.segments && item.segments.length) {
        const pending = item.segments.find((s) => s.pos <= s.end)
        firstStart = pending ? pending.pos : 0
      }
      let probe
      try {
        probe = await this.openRange(firstStart, null)
      } catch (err) {
        if (!err.noResume) throw err
        // Server stopped supporting ranges: start again from byte 0.
        this.ctx.log?.(`[${item.id}] resume not supported any more, restarting`)
        item.segments = []
        item.downloaded = 0
        item.resumable = false
        firstStart = 0
        probe = await this.openRange(0, null)
      }
      const { res } = probe
      const total = this.parseTotal(res, firstStart)
      const resumable = res.statusCode === 206
      const etag = res.headers.etag || null
      const lastModified = res.headers['last-modified'] || null

      // Detect a changed remote file between sessions.
      const known = item.size > 0 && item.downloaded > 0
      if (known && ((total > 0 && total !== item.size) || (item.etag && etag && item.etag !== etag) || (firstStart > 0 && !resumable))) {
        this.ctx.log?.(`[${item.id}] remote file changed or lost resume support, restarting`)
        item.segments = []
        item.downloaded = 0
        if (item.tempPath) await fs.promises.rm(item.tempPath, { force: true })
        if (firstStart > 0) {
          probe.req.destroy()
          return this.start()
        }
      }

      item.size = total
      item.resumable = resumable && total > 0
      item.etag = etag
      item.lastModified = lastModified
      item.mime = res.headers['content-type'] || item.mime || null
      item.finalUrl = probe.url

      // 2. Decide on a file name / path (first run only).
      if (!item.path) {
        let name = item.filename
        if (!name) {
          name = filenameFromDisposition(res.headers['content-disposition']) || filenameFromUrl(probe.url) || filenameFromUrl(item.url) || 'download'
          if (!path.extname(name)) {
            const ext = extForMime(item.mime)
            if (ext) name += '.' + ext
          }
        }
        name = sanitizeFilename(name)
        const dir = this.ctx.resolveDir(item, name)
        await fs.promises.mkdir(dir, { recursive: true })
        let target = path.join(dir, name)
        if (this.settings.onConflict !== 'overwrite') target = uniquePath(target, this.ctx.takenPaths(item.id))
        item.path = target
        item.filename = path.basename(target)
        item.tempPath = target + '.osdm'
        this.emit('meta')
      }

      // 3. Open/prepare the temp file.
      const exists = fs.existsSync(item.tempPath)
      if (!item.resumable || !exists || !item.segments || !item.segments.length) {
        item.segments = []
        item.downloaded = 0
      }
      this.fh = await fs.promises.open(item.tempPath, exists && item.segments.length ? 'r+' : 'w+')
      if (total > 0) await ensureSpace(path.dirname(item.tempPath), total - item.downloaded)
      if (item.resumable && !item.segments.length) {
        if (total > 16 * 1024 * 1024) await makeSparse(item.tempPath)
        await this.fh.truncate(total)
        item.segments = this.initialSegments(total)
      } else if (!item.resumable) {
        item.segments = [{ start: 0, end: total > 0 ? total - 1 : Number.MAX_SAFE_INTEGER, pos: 0 }]
      }

      item.status = 'downloading'
      this.emit('update')

      // 4. Run workers.
      const first = item.segments.find((s) => s.pos === firstStart && s.pos <= s.end)
      const workers = []
      if (first) workers.push(this.worker(first, probe))
      else probe.req.destroy()
      this.workers = workers
      this.fillConnections(first ? 1 : 0)
      // workers array may grow while we wait (dynamic splitting).
      while (true) {
        const n = this.workers.length
        await Promise.allSettled(this.workers)
        if (this.workers.length === n) break
      }

      if (this.fatal) throw this.fatal
      if (this.stopped) return this.finishPaused()

      const incomplete = item.segments.some((s) => s.pos <= s.end) && item.size > 0
      if (incomplete) throw new Error('Download ended before all data was received')

      await this.fh.close()
      this.fh = null
      if (item.size <= 0) item.size = item.downloaded

      // 5. Verify checksum.
      if (item.checksum && item.checksum.value) {
        item.status = 'verifying'
        this.emit('update')
        const actual = await hashFile(item.tempPath, item.checksum.algo || 'sha256')
        if (actual.toLowerCase() !== item.checksum.value.trim().toLowerCase()) {
          throw Object.assign(new Error(`Checksum mismatch (got ${actual})`), { fatal: true })
        }
      }

      // 6. Move into place.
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
      this.abortAll()
      item.status = 'error'
      item.error = err.message || String(err)
      // Network trouble can be retried later; bad links, checksums and full disks cannot.
      item.retryable = !err.fatal && !err.noResume && !/checksum/i.test(item.error)
      this.emit('update')
      this.emit('failed', err)
    }
  }

  async finishPaused () {
    this.abortAll()
    await this.closeFile()
    this.item.status = this.item.status === 'queued' ? 'queued' : 'paused'
    this.meter.reset()
    this.emit('update')
    this.emit('stopped')
  }

  async closeFile () {
    if (this.fh) {
      try { await this.fh.close() } catch { /* ignore */ }
      this.fh = null
    }
  }

  parseTotal (res, rangeStart) {
    const cr = res.headers['content-range']
    if (res.statusCode === 206 && cr) {
      const m = /\/(\d+)\s*$/.exec(cr)
      if (m) return parseInt(m[1], 10)
    }
    const len = parseInt(res.headers['content-length'], 10)
    if (Number.isFinite(len)) return res.statusCode === 206 ? len + rangeStart : len
    return -1
  }

  initialSegments (total) {
    const conns = Math.max(1, Math.min(32, this.item.connections || this.settings.connections || 8))
    const n = Math.max(1, Math.min(conns, Math.floor(total / MIN_SPLIT)))
    const size = Math.ceil(total / n)
    const segs = []
    for (let i = 0; i < n; i++) {
      const start = i * size
      const end = Math.min(total - 1, start + size - 1)
      if (start <= end) segs.push({ start, end, pos: start })
    }
    return segs
  }

  wantedConnections () {
    return Math.max(1, Math.min(32, this.item.connections || this.settings.connections || 8))
  }

  /** Start more workers on idle or splittable segments until we hit the connection count. */
  fillConnections () {
    if (this.stopped || this.fatal || !this.item.resumable) return
    while (this.active.size + this.pendingStarts() < this.wantedConnections()) {
      const seg = this.nextSegment()
      if (!seg) break
      seg._busy = true
      this.workers.push(this.worker(seg, null))
    }
  }

  pendingStarts () {
    return this.item.segments.filter((s) => s._busy && !this.active.has(s)).length
  }

  nextSegment () {
    const segs = this.item.segments
    const idle = segs.find((s) => !s._busy && s.pos <= s.end)
    if (idle) return idle
    // Dynamic splitting: halve the busy segment with the most bytes left.
    let best = null
    for (const s of segs) {
      if (s.pos > s.end) continue
      const left = s.end - s.pos + 1
      if (left >= MIN_SPLIT * 2 && (!best || left > best.end - best.pos + 1)) best = s
    }
    if (!best) return null
    const mid = best.pos + Math.floor((best.end - best.pos + 1) / 2)
    const seg = { start: mid, end: best.end, pos: mid }
    best.end = mid - 1
    segs.push(seg)
    segs.sort((a, b) => a.start - b.start)
    return seg
  }

  async openRange (from, to) {
    const extra = {}
    if (from > 0 || to !== null) extra.Range = `bytes=${from}-${to !== null ? to : ''}`
    else extra.Range = 'bytes=0-'
    const opts = this.requestOptions(extra)
    const r = await httpRequest(this.item.url, opts)
    if (r.res.statusCode >= 400) {
      r.res.resume()
      throw new HttpError(r.res.statusCode, `Server responded ${r.res.statusCode} ${r.res.statusMessage || ''}`.trim())
    }
    if (from > 0 && r.res.statusCode !== 206) {
      r.req.destroy()
      throw Object.assign(new Error('Server does not support resuming this file'), { noResume: true })
    }
    return r
  }

  async worker (seg, initial) {
    seg._busy = true
    let attempt = 0
    let conn = initial
    const maxRetries = this.settings.maxRetries ?? 10
    try {
      while (!this.stopped && !this.fatal && seg.pos <= seg.end) {
        try {
          if (!conn) {
            const to = this.item.resumable ? seg.end : null
            conn = await this.openRange(seg.pos, to)
            if (this.stopped) { conn.req.destroy(); break }
          }
          this.active.set(seg, conn)
          await this.pump(seg, conn)
          attempt = 0
          if (!this.item.resumable && seg.end === Number.MAX_SAFE_INTEGER && !this.stopped) {
            // Unknown length stream finished normally.
            seg.end = seg.pos - 1
          }
        } catch (err) {
          if (this.stopped || this.fatal) break
          if (err.fatal || err.noResume) {
            this.fatal = err
            this.abortAll()
            break
          }
          attempt++
          if (attempt > maxRetries) {
            this.fatal = err
            this.abortAll()
            break
          }
          this.ctx.log?.(`[${this.item.id}] segment ${seg.start} retry ${attempt}: ${err.message}`)
          if (!this.item.resumable) {
            // Cannot continue a non-resumable stream: start over.
            seg.pos = 0
            this.item.downloaded = 0
          }
          await sleep(Math.min(30000, 1000 * 2 ** (attempt - 1)))
        } finally {
          if (conn) { try { conn.req.destroy() } catch {} }
          conn = null
          this.active.delete(seg)
        }
      }
    } finally {
      seg._busy = false
      this.active.delete(seg)
      if (!this.stopped && !this.fatal) this.fillConnections()
    }
  }

  async pump (seg, { res }) {
    const global = this.ctx.globalLimiter
    // Coalesce small network chunks into larger positional writes.
    let bufs = []
    let buffered = 0
    const flush = async () => {
      if (!buffered || !this.fh) return
      // The segment may have been split while we were buffering: keep only the bytes that are still ours.
      const n = Math.min(buffered, seg.end - seg.pos + 1)
      if (n <= 0) { bufs = []; buffered = 0; return }
      const all = bufs.length === 1 ? bufs[0] : Buffer.concat(bufs, buffered)
      const data = n < all.length ? all.subarray(0, n) : all
      bufs = []
      buffered = 0
      await this.fh.write(data, 0, n, seg.pos)
      seg.pos += n
      this.item.downloaded += n
    }
    try {
      for await (const chunk of res) {
        if (this.stopped || this.fatal) return
        await global.take(chunk.length)
        await this.limiter.take(chunk.length)
        if (this.stopped || this.fatal) return
        // seg.end may have shrunk because of a split.
        const room = seg.end - (seg.pos + buffered) + 1
        if (room <= 0) return
        const buf = chunk.length > room ? chunk.subarray(0, room) : chunk
        bufs.push(buf)
        buffered += buf.length
        this.meter.add(buf.length)
        if (seg.pos + buffered > seg.end) return
        if (buffered >= FLUSH_AT) await flush()
      }
    } finally {
      await flush()
    }
    if (seg.pos <= seg.end && seg.end !== Number.MAX_SAFE_INTEGER) {
      throw new Error('Connection closed early')
    }
  }

  abortAll () {
    for (const { req } of this.active.values()) {
      try { req.destroy() } catch { /* ignore */ }
    }
  }

  pause () {
    this.stopped = true
    this.abortAll()
  }
}
