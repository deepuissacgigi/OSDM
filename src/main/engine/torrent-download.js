import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import WebTorrent from 'webtorrent'
import { httpRequest } from './http-client.js'
import { sanitizeFilename, ensureSpace } from './util.js'

const EXTRA_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'wss://tracker.openwebtorrent.com'
]

const PRIORITY = { high: 2, normal: 0, low: -1 }
const SEQ_WINDOW = 24 // pieces kept "critical" ahead of the playback point

/** Extra tracker URLs the user typed in Settings (one per line or space separated). */
export function customTrackers (text) {
  return String(text || '').split(/[\s,]+/).filter((t) => /^(udp|https?|wss?):\/\/\S+$/i.test(t))
}

/** Owns the single shared WebTorrent client. Created lazily. */
export class TorrentClient {
  constructor ({ settings, log }) {
    this.getSettings = settings
    this.log = log
    this._client = null
  }

  get client () {
    if (!this._client) {
      const s = this.getSettings()
      this._client = new WebTorrent({
        torrentPort: s.torrentPort || 0,
        dhtPort: s.torrentPort || 0,
        maxConns: s.torrentMaxPeers || 55,
        natUpnp: s.torrentUpnp !== false,
        natPmp: s.torrentUpnp !== false,
        dht: s.torrentDht !== false,
        utp: s.torrentUtp !== false,
        lsd: s.torrentLsd !== false,
        utPex: s.torrentPex !== false,
        // 0 = plain only, 1 = prefer encrypted, 2 = require encrypted
        secure: { off: 0, prefer: 1, require: 2 }[s.torrentEncryption || 'prefer'] ?? 1,
        ...(s.torrentBlocklist ? { blocklist: s.torrentBlocklist } : {})
      })
      this._client.on('error', (err) => this.log?.('[torrent] client error: ' + err.message))
      this.applyLimits()
    }
    return this._client
  }

  get started () { return !!this._client }

  applyLimits () {
    if (!this._client) return
    const s = this.getSettings()
    this._client.throttleDownload(s.speedLimit > 0 ? s.speedLimit : -1)
    this._client.throttleUpload(s.torrentUploadLimit > 0 ? s.torrentUploadLimit : -1)
  }

  get uploadSpeed () { return this._client ? this._client.uploadSpeed : 0 }

  destroy () {
    return new Promise((resolve) => {
      if (!this._client) return resolve()
      this._client.destroy(() => resolve())
      this._client = null
    })
  }
}

/** Extract the info hash from a magnet link (hex or base32). */
export function magnetInfoHash (magnet) {
  const m = /xt=urn:bt[im]h:([a-z0-9]+)/i.exec(magnet || '')
  if (!m) return null
  const v = m[1]
  if (v.length === 40) return v.toLowerCase()
  if (v.length === 32) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
    let bits = ''
    for (const c of v.toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, '0')
    let hex = ''
    for (let i = 0; i + 4 <= bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16)
    return hex.slice(0, 40)
  }
  return null
}

export function magnetName (magnet) {
  const m = /[?&]dn=([^&]+)/i.exec(magnet || '')
  if (!m) return null
  try { return decodeURIComponent(m[1].replace(/\+/g, ' ')) } catch { return m[1] }
}

/**
 * One torrent (from magnet, .torrent file or .torrent URL).
 * Events: update, meta, select-files, done, failed, stopped.
 */
export class TorrentDownload extends EventEmitter {
  constructor (item, ctx) {
    super()
    this.item = item
    this.ctx = ctx
    this.torrent = null
    this.stopped = false
    this.finished = false
    this.banned = new Set(item.bannedPeers || [])
  }

  get settings () { return this.ctx.settings }

  get stats () {
    const t = this.torrent
    if (!t) return { speed: 0, uploadSpeed: 0, peers: 0 }
    return { speed: Math.round(t.downloadSpeed), uploadSpeed: Math.round(t.uploadSpeed), peers: t.numPeers }
  }

  peerList () {
    const t = this.torrent
    if (!t || !t.wires) return []
    return t.wires.slice(0, 200).map((w) => ({
      address: w.remoteAddress ? `${w.remoteAddress}:${w.remotePort}` : '?',
      type: w.type || '',
      client: w.peerExtendedHandshake?.v ? String(w.peerExtendedHandshake.v) : '',
      down: Math.round(w.downloadSpeed()),
      up: Math.round(w.uploadSpeed()),
      choked: !!w.peerChoking
    }))
  }

  /** Fraction of pieces we have, in `buckets` slices of the whole torrent. */
  pieceMap (buckets = 96) {
    const t = this.torrent
    if (!t?.bitfield || !t.pieces?.length) return []
    const n = t.pieces.length
    const b = Math.min(buckets, n)
    const out = []
    for (let k = 0; k < b; k++) {
      const from = Math.floor((k * n) / b)
      const to = Math.floor(((k + 1) * n) / b)
      let have = 0
      for (let p = from; p < to; p++) if (t.bitfield.get(p)) have++
      out.push(to > from ? have / (to - from) : 0)
    }
    return out
  }

  /** Seeds, peers and how much of the missing data nobody connected has. */
  health () {
    const t = this.torrent
    if (!t || !t.wires) return null
    const wires = t.wires
    const seeds = wires.filter((w) => w.isSeeder).length
    let missing = 0
    let sampled = 0
    if (t.pieces?.length && t.bitfield) {
      const step = Math.max(1, Math.ceil(t.pieces.length / 400))
      for (let p = 0; p < t.pieces.length; p += step) {
        if (t.bitfield.get(p)) continue
        sampled++
        if (!wires.some((w) => w.peerPieces?.get(p))) missing++
      }
    }
    return { seeds, peers: wires.length, unavailable: sampled ? missing / sampled : 0 }
  }

  trackers () {
    const t = this.torrent
    return t ? [...new Set((t.announce || []).map(String))] : []
  }

  /** Stop talking to a peer for good (until the app is restarted). */
  banPeer (address) {
    const i = String(address).lastIndexOf(':')
    const ip = i > 0 ? String(address).slice(0, i).replace(/^\[|\]$/g, '') : String(address)
    this.banned.add(ip)
    this.item.bannedPeers = [...this.banned]
    const t = this.torrent
    if (!t) return
    try { t.removePeer(address) } catch { /* not a known peer */ }
    for (const w of t.wires || []) if (w.remoteAddress === ip) w.destroy()
  }

  /** 'high' | 'normal' | 'low' for one file; takes effect immediately. */
  setFilePriority (index, priority) {
    const entry = this.item.files?.[index]
    if (!entry || !(priority in PRIORITY)) return
    entry.priority = priority
    const f = this.torrent?.ready ? this.torrent.files[index] : null
    if (f && entry.selected) { f.deselect(); f.select(PRIORITY[priority]) }
  }

  /**
   * Per-torrent limits (approximate): upload by choking peers while we are over the cap,
   * download by pausing new piece requests while we are over it.
   */
  enforceLimits () {
    const t = this.torrent
    if (!t?.ready || this.finished === undefined) return
    const up = this.item.uploadLimit || 0
    if (up > 0) {
      const over = t.uploadSpeed > up
      for (const w of t.wires || []) {
        if (over && !w.amChoking) w.choke()
        else if (!over && w.amChoking && w.peerInterested) w.unchoke()
      }
    }
    const down = this.item.speedLimit || 0
    if (down > 0 && !this.finished) {
      const over = t.downloadSpeed > down
      if (over !== !!this._downThrottled) {
        this._downThrottled = over
        t.files.forEach((f, i) => {
          const e = this.item.files?.[i]
          if (!e?.selected) return
          if (over) f.deselect()
          else f.select(PRIORITY[e.priority] ?? 0)
        })
      }
    } else if (this._downThrottled) {
      this._downThrottled = false
      this.applySelectionQuiet()
    }
  }

  applySelectionQuiet () {
    const t = this.torrent
    if (!t?.ready) return
    t.files.forEach((f, i) => { const e = this.item.files?.[i]; if (e?.selected) f.select(PRIORITY[e.priority] ?? 0); else f.deselect() })
  }

  /** Download pieces in order so the file can be played while it downloads. */
  setSequential (on) {
    this.item.sequential = !!on
    if (on) this.pushSequential()
  }

  pushSequential () {
    const t = this.torrent
    if (!t?.ready || !t.bitfield || !this.item.files) return
    for (let i = 0; i < t.files.length; i++) {
      if (!this.item.files[i]?.selected) continue
      const f = t.files[i]
      if (f.done) continue
      const start = f._startPiece
      const end = f._endPiece
      let p = start
      while (p <= end && t.bitfield.get(p)) p++
      if (p <= end) t.critical(p, Math.min(end, p + SEQ_WINDOW))
      return
    }
  }

  async resolveSource () {
    const item = this.item
    if (item.torrentFile && fs.existsSync(item.torrentFile)) return fs.promises.readFile(item.torrentFile)
    if (item.magnet) return item.magnet
    if (/^https?:/i.test(item.url || '')) {
      // Fetch the .torrent file over HTTP.
      const { res } = await httpRequest(item.url, {
        headers: item.referer ? { Referer: item.referer, ...(item.cookies ? { Cookie: item.cookies } : {}) } : {},
        proxy: this.settings.proxyEnabled ? this.settings.proxy : null,
        timeout: (this.settings.timeoutSec || 30) * 1000
      })
      if (res.statusCode >= 400) { res.resume(); throw new Error(`Could not fetch .torrent (HTTP ${res.statusCode})`) }
      const chunks = []
      let size = 0
      for await (const c of res) {
        size += c.length
        if (size > 50 * 1024 * 1024) throw new Error('.torrent file too large')
        chunks.push(c)
      }
      return Buffer.concat(chunks)
    }
    throw new Error('No torrent source')
  }

  async start () {
    const item = this.item
    this.stopped = false
    this.finished = false
    item.status = 'connecting'
    item.error = null
    this.emit('update')
    try {
      const source = await this.resolveSource()
      if (this.stopped) return this.finishStopped()
      const client = this.ctx.torrentClient.client
      if (item.infoHash) {
        const existing = await client.get(item.infoHash)
        if (existing) existing.destroy()
      }
      const dir = item.dir || this.ctx.resolveDir(item, (item.filename || 'torrent') + '.torrent')
      item.dir = dir
      await fs.promises.mkdir(dir, { recursive: true })
      const extra = [...(this.settings.torrentExtraTrackers === false ? [] : EXTRA_TRACKERS), ...customTrackers(this.settings.torrentTrackers)]
      const t = client.add(source, {
        path: dir,
        deselect: true,
        announce: extra,
        maxWebConns: 8
      })
      this.torrent = t
      t.on('wire', (w) => { if (this.banned.has(w.remoteAddress)) w.destroy() })
      t.on('error', (err) => this.fail(err))
      t.on('warning', (err) => this.ctx.log?.(`[${item.id}] torrent warning: ${err.message || err}`))
      t.on('infoHash', () => { item.infoHash = t.infoHash })
      t.on('metadata', () => this.onMetadata())
      t.on('ready', () => this.onReady())
      t.on('upload', () => { item.uploaded = (item.uploadedBase || 0) + t.uploaded })
      if (t.ready) this.onReady()
    } catch (err) {
      this.fail(err)
    }
  }

  async onMetadata () {
    const t = this.torrent
    const item = this.item
    item.infoHash = t.infoHash
    item.filename = sanitizeFilename(t.name, 'torrent')
    item.path = path.join(item.dir, t.name)
    item.totalSize = t.length
    try {
      const file = path.join(this.ctx.torrentDataDir, `${t.infoHash}.torrent`)
      if (!item.torrentFile || !fs.existsSync(item.torrentFile)) {
        await fs.promises.mkdir(this.ctx.torrentDataDir, { recursive: true })
        await fs.promises.writeFile(file, t.torrentFile)
        item.torrentFile = file
      }
    } catch (err) {
      this.ctx.log?.('could not save .torrent: ' + err.message)
    }
    const prev = new Map((item.files || []).map((f) => [f.path, f.selected]))
    item.files = t.files.map((f, index) => ({
      index,
      path: f.path.split(/[\\/]/).slice(1).join('/') || f.name,
      length: f.length,
      selected: prev.has(f.path.split(/[\\/]/).slice(1).join('/') || f.name) ? prev.get(f.path.split(/[\\/]/).slice(1).join('/') || f.name) : true,
      downloaded: 0
    }))
    this.recalcSize()
    this.emit('meta')
    this.emit('update')
  }

  onReady () {
    if (this._readyHandled) return
    this._readyHandled = true
    const item = this.item
    if (!item.files) this.onMetadata()
    if (!item.selectionDone && this.settings.torrentAskFiles !== false && item.files.length > 1 && !item.autoSelect) {
      item.status = 'awaiting-selection'
      this.emit('update')
      this.emit('select-files')
      return
    }
    item.selectionDone = true
    this.applySelection()
  }

  /** Called by the UI (or automatically) with the indexes to download. */
  setSelection (indexes) {
    const set = new Set(indexes)
    for (const f of this.item.files || []) f.selected = set.has(f.index)
    this.item.selectionDone = true
    this.recalcSize()
    if (this.torrent && this.torrent.ready) this.applySelection()
  }

  recalcSize () {
    const files = this.item.files || []
    this.item.size = files.filter((f) => f.selected).reduce((s, f) => s + f.length, 0)
  }

  applySelection () {
    const t = this.torrent
    if (!t || t.destroyed) return
    const item = this.item
    ensureSpace(item.dir, item.size - (item.downloaded || 0)).catch((err) => this.fail(err))
    t.files.forEach((f, i) => {
      if (item.files[i]?.selected) f.select(PRIORITY[item.files[i].priority] ?? 0)
      else f.deselect()
    })
    item.status = this.isComplete() ? (this.shouldSeed() ? 'seeding' : 'completed') : 'downloading'
    this.emit('update')
    // Defer: destroying the torrent inside WebTorrent's own 'done' loop crashes it.
    for (const f of t.files) f.once('done', () => setImmediate(() => this.checkComplete()))
    this.checkComplete()
  }

  isComplete () {
    const t = this.torrent
    if (!t || !t.ready) return false
    return t.files.every((f, i) => !this.item.files[i]?.selected || f.done || f.downloaded >= f.length)
  }

  shouldSeed () {
    const s = this.settings
    if (this.item.seed === false) return false
    if (s.torrentSeed === false) return false
    const limit = this.item.ratioLimit ?? s.torrentRatioLimit ?? 1
    if (limit > 0 && this.ratio() >= limit) return false
    const hours = this.item.seedTimeLimit ?? s.torrentSeedHours ?? 0
    if (hours > 0 && this.item.seedingSince && Date.now() - this.item.seedingSince >= hours * 3600000) return false
    return true
  }

  ratio () {
    const size = this.item.size || 1
    return (this.item.uploaded || 0) / size
  }

  /** Refresh progress fields; called periodically by the manager. */
  tick () {
    const t = this.torrent
    const item = this.item
    if (!t || !t.ready || !item.files) return
    let downloaded = 0
    t.files.forEach((f, i) => {
      const entry = item.files[i]
      if (!entry) return
      entry.downloaded = Math.min(f.length, f.downloaded)
      if (entry.selected) downloaded += entry.downloaded
    })
    item.downloaded = downloaded
    item.uploaded = (item.uploadedBase || 0) + t.uploaded
    item.peers = t.numPeers
    this.enforceLimits()
    if (item.sequential && !this.finished && !this._downThrottled) this.pushSequential()
    if (item.status === 'seeding' && !this.shouldSeed()) this.stopSeeding()
    else this.checkComplete()
  }

  checkComplete () {
    if (this.finished || this.stopped || !this.item.selectionDone) return
    if (!this.isComplete()) return
    this.finished = true
    const item = this.item
    item.downloaded = item.size
    item.completedAt = Date.now()
    if (this.shouldSeed()) {
      item.status = 'seeding'
      item.seedingSince = item.seedingSince || Date.now()
    } else {
      item.status = 'completed'
      this.release()
    }
    this.emit('update')
    this.emit('done')
  }

  stopSeeding () {
    this.item.status = 'completed'
    this.release()
    this.emit('update')
    this.emit('stopped')
  }

  release () {
    const t = this.torrent
    this.torrent = null
    if (t && !t.destroyed) {
      this.item.uploadedBase = (this.item.uploadedBase || 0) + t.uploaded
      t.destroy({ destroyStore: false })
    }
  }

  fail (err) {
    if (this.stopped) return
    const msg = err?.message || String(err)
    this.release()
    this.item.retryable = !err?.fatal && !/duplicate torrent/i.test(msg)
    if (/duplicate torrent/i.test(msg)) {
      this.item.status = 'error'
      this.item.error = 'This torrent is already in the list'
    } else {
      this.item.status = 'error'
      this.item.error = msg
    }
    this.emit('update')
    this.emit('failed', err)
  }

  finishStopped () {
    this.emit('update')
    this.emit('stopped')
  }

  pause () {
    if (this.stopped) return
    this.stopped = true
    const wasSeeding = this.item.status === 'seeding'
    this.release()
    if (this.item.status !== 'queued') this.item.status = wasSeeding ? 'completed' : 'paused'
    this.finishStopped()
  }
}
