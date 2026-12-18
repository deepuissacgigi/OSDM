import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { HttpDownload } from './http-download.js'
import { FtpDownload, isFtpUrl } from './ftp-download.js'
import { TorrentDownload, TorrentClient, magnetInfoHash, magnetName } from './torrent-download.js'
import { Stats } from '../stats.js'
import { MediaDownload, MediaTools, isMediaSite, isStreamUrl } from './media-download.js'
import { TokenBucket } from './throttle.js'
import {
  uid, categoryFor, writeJsonAtomic, writeTextAtomic, isMagnet, isHttpUrl, expandBatchPattern, filenameFromUrl, sanitizeFilename
} from './util.js'

export const ACTIVE = new Set(['connecting', 'downloading', 'verifying', 'processing', 'awaiting-selection'])

export function defaultSettings (downloadDir) {
  return {
    downloadDir,
    useCategoryFolders: true,
    maxConcurrent: 3,
    connections: 8,
    speedLimit: 0,
    speedLimitAlt: 512 * 1024,
    altSpeedActive: false,
    maxRetries: 10,
    timeoutSec: 30,
    onConflict: 'rename',
    userAgent: '',
    proxyEnabled: false,
    proxy: '',
    allowInsecure: false,
    autoStart: true,
    resumeOnStartup: true,
    torrentPort: 0,
    torrentUpnp: true,
    torrentDht: true,
    torrentUtp: true,
    torrentAskFiles: true,
    torrentSeed: true,
    torrentRatioLimit: 1,
    torrentUploadLimit: 0,
    torrentMaxPeers: 55,
    torrentExtraTrackers: true,
    torrentDir: '',
    mediaAutoDetect: true,
    mediaQuality: 'best',
    mediaCookiesBrowser: '',
    ytdlpPath: '',
    ffmpegPath: '',
    clipboardMonitor: true,
    browserIntegration: true,
    browserShowDialog: true,
    browserMinSize: 0,
    browserPort: 17788,
    browserToken: '',
    browserRequireToken: true,
    notifications: true,
    autoCheckUpdates: true,
    autoRetry: true,
    autoExtract: false,
    autoUpdateYtdlp: true,
    ytdlpCheckedAt: 0,
    extractDeleteArchive: false,
    density: 'comfortable',
    groupByDate: true,
    windowEffect: 'mica',
    language: 'system',
    miniOpen: false,
    miniBounds: null,
    trayClick: 'popup',
    trayAnimation: true,
    torrentSeedHours: 0,
    torrentMaxSeeding: 0,
    torrentEncryption: 'prefer',
    torrentBlocklist: '',
    torrentTrackers: '',
    torrentLsd: true,
    torrentPex: true,
    torrentVpnAdapter: '',
    torrentScript: '',
    rssFeeds: [],
    rssIntervalMin: 30,
    accentColor: 'system',
    welcomeDone: false,
    autoRetryMinutes: 2,
    autoRetryMax: 5,
    defenderScan: false,
    siteRules: [],
    autoDownloadUpdates: true,
    startWithWindows: false,
    startMinimized: false,
    closeToTray: true,
    preventSleep: true,
    confirmDelete: true,
    theme: 'system',
    afterQueue: 'none',
    scheduler: { enabled: false, start: '02:00', stop: '07:00', days: [0, 1, 2, 3, 4, 5, 6] }
  }
}

/** Fields of an item that the UI list needs (no segments / file lists). */
function uniqueTarget (p) {
  if (!fs.existsSync(p)) return p
  const ext = path.extname(p)
  const base = p.slice(0, p.length - ext.length)
  for (let n = 1; ; n++) if (!fs.existsSync(`${base} (${n})${ext}`)) return `${base} (${n})${ext}`
}

function snapshotOf (item, task) {
  const stats = task ? task.stats : {}
  const speed = stats.speed || 0
  const left = item.size > 0 ? item.size - item.downloaded : 0
  return {
    id: item.id,
    type: item.type,
    url: item.url || item.magnet || '',
    filename: item.filename || item.url,
    size: item.size,
    downloaded: item.downloaded,
    status: item.status,
    error: item.error,
    speed,
    uploadSpeed: stats.uploadSpeed || 0,
    connections: stats.connections || 0,
    peers: stats.peers || 0,
    eta: speed > 0 && left > 0 ? Math.round(left / speed) : null,
    category: item.category,
    dir: item.dir,
    path: item.path,
    addedAt: item.addedAt,
    completedAt: item.completedAt,
    uploaded: item.uploaded || 0,
    resumable: item.type === 'http' || item.type === 'ftp' ? !!item.resumable : true,
    order: item.order,
    speedLimit: item.speedLimit || 0,
    scheduled: !!item.scheduled,
    scan: item.scan || null,
    scanDetail: item.scanDetail || null,
    retryable: !!item.retryable,
    autoRetries: item.autoRetries || 0,
    openWhenDone: !!item.openWhenDone,
    extract: item.extract || null,
    thumbnail: item.thumbnail || null,
    hasFile: !!(item.path && (item.status === 'completed' || item.status === 'seeding')),
    extractDetail: item.extractDetail || null
  }
}

export class DownloadManager extends EventEmitter {
  constructor ({ dataDir, defaultDownloadDir, log = () => {}, trash = null }) {
    super()
    this.dataDir = dataDir
    this.log = log
    this.trash = trash || ((p) => fs.promises.rm(p, { recursive: true, force: true }))
    this.itemsFile = path.join(dataDir, 'downloads.json')
    this.settingsFile = path.join(dataDir, 'settings.json')
    this.items = []
    this.tasks = new Map()
    this.settings = defaultSettings(defaultDownloadDir)
    this.globalLimiter = new TokenBucket(0)
    this.torrentClient = new TorrentClient({ settings: () => this.settings, log })
    this.mediaTools = new MediaTools({ binDir: path.join(dataDir, 'bin'), settings: () => this.settings, log })
    this.dirty = false
    this.hadActivity = false
    this.timers = []
    this.stats = new Stats(path.join(dataDir, 'stats.json'))
  }

  // ---------- persistence ----------

  load () {
    fs.mkdirSync(this.dataDir, { recursive: true })
    // Cookie files for video downloads are deleted when each one finishes; a crash can leave some behind.
    fs.rm(path.join(this.dataDir, 'cookies'), { recursive: true, force: true }, () => {})
    this.stats.load()
    try {
      const s = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8'))
      this.settings = { ...this.settings, ...s, scheduler: { ...this.settings.scheduler, ...(s.scheduler || {}) } }
    } catch { /* first run */ }
    try {
      this.items = JSON.parse(fs.readFileSync(this.itemsFile, 'utf8'))
    } catch {
      this.items = []
      try { this.items = JSON.parse(fs.readFileSync(this.itemsFile + '.tmp', 'utf8')) } catch { /* none */ }
    }
    for (const item of this.items) {
      if (ACTIVE.has(item.status)) item.status = this.settings.resumeOnStartup ? 'queued' : 'paused'
      if (item.status === 'seeding') item.status = 'seeding-restore'
    }
    this.applySpeedLimit()
  }

  async save () {
    this.dirty = false
    // Fields starting with "_" are runtime-only. One compact pass: no copy of the list, no indentation.
    const text = JSON.stringify(this.items, (k, v) => (k.charCodeAt(0) === 95 ? undefined : v))
    await writeTextAtomic(this.itemsFile, text)
  }

  async saveSettings () {
    await writeJsonAtomic(this.settingsFile, this.settings)
  }

  markDirty () { this.dirty = true }

  // ---------- lifecycle ----------

  startLoops () {
    this.timers.push(setInterval(() => this.tick(), 500))
    this.timers.push(setInterval(() => { if (this.dirty) this.save().catch((e) => this.log('save failed: ' + e.message)) }, 3000))
    this.timers.push(setInterval(() => this.checkScheduler(), 20000))
    this.timers.push(setInterval(() => this.retryFailed(false), 30000))
    this.timers.push(setInterval(() => this.stats.save().catch((e) => this.log('stats save failed: ' + e.message)), 30000))
    for (const item of this.items) {
      if (item.status === 'seeding-restore') {
        item.status = 'queued'
        this.startTask(item)
      }
    }
    this.checkScheduler()
    this.pump()
  }

  async shutdown () {
    for (const t of this.timers) clearInterval(t)
    const seeding = this.items.filter((i) => i.status === 'seeding')
    for (const task of this.tasks.values()) {
      task._shuttingDown = true
      task.pause()
    }
    // Give tasks a moment to flush buffers.
    const deadline = Date.now() + 3000
    while (this.tasks.size && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
    for (const item of this.items) {
      if (item.status === 'paused' && item._wasActive) item.status = 'queued'
    }
    for (const item of seeding) item.status = 'seeding' // resume seeding next launch
    await this.save()
    await this.stats.save().catch(() => {})
    await this.torrentClient.destroy()
  }

  // ---------- settings ----------

  async updateSettings (patch) {
    const prev = this.settings
    this.settings = { ...prev, ...patch, scheduler: { ...prev.scheduler, ...(patch.scheduler || {}) } }
    this.applySpeedLimit()
    await this.saveSettings()
    this.pump()
    this.emit('settings', this.settings)
    return this.settings
  }

  effectiveSpeedLimit () {
    return this.settings.altSpeedActive ? this.settings.speedLimitAlt : this.settings.speedLimit
  }

  applySpeedLimit () {
    const limit = this.effectiveSpeedLimit()
    this.globalLimiter.setRate(limit)
    if (this.torrentClient.started) {
      this.torrentClient.getSettings = () => ({ ...this.settings, speedLimit: limit })
      this.torrentClient.applyLimits()
    }
  }

  // ---------- helpers ----------

  get (id) { return this.items.find((i) => i.id === id) }

  takenPaths (exceptId) {
    const set = new Set()
    for (const i of this.items) {
      if (i.id !== exceptId && i.path && i.status !== 'completed') set.add(i.path.toLowerCase())
    }
    return set
  }

  resolveDir (item, name) {
    if (item.dir) return item.dir
    let cat
    if (item.type === 'torrent') cat = 'Torrents'
    else if (item.type === 'media') cat = item.media?.quality === 'audio' ? 'Music' : 'Video'
    else cat = categoryFor(name)
    item.category = cat
    let base = this.settings.downloadDir
    if (item.type === 'torrent' && this.settings.torrentDir) return this.settings.torrentDir
    if (this.settings.useCategoryFolders) base = path.join(base, cat)
    return base
  }

  taskContext () {
    return {
      settings: this.settings,
      globalLimiter: this.globalLimiter,
      torrentClient: this.torrentClient,
      torrentDataDir: path.join(this.dataDir, 'torrents'),
      mediaTools: this.mediaTools,
      takenPaths: (id) => this.takenPaths(id),
      resolveDir: (item, name) => this.resolveDir(item, name),
      log: this.log
    }
  }

  // ---------- adding ----------

  /**
   * Add one or more downloads.
   * opts: { urls: string[] | string, dir, filename, referer, cookies, headers, connections,
   *         checksum, start: 'now'|'queue'|'schedule'|'paused', media, torrentFile (Buffer/path),
   *         allowDuplicate, auth, speedLimit, autoSelectFiles }
   */
  add (opts) {
    const added = []
    const duplicates = []
    let sources = []
    if (opts.torrentPath) sources.push({ kind: 'torrent-file', value: opts.torrentPath })
    const urls = Array.isArray(opts.urls) ? opts.urls : String(opts.urls || '').split(/\r?\n/)
    for (let u of urls) {
      u = u.trim()
      if (!u) continue
      for (const x of expandBatchPattern(u)) sources.push({ kind: 'url', value: x })
    }
    if (sources.length > 1 && opts.filename) opts = { ...opts, filename: null }

    const order = Math.max(0, ...this.items.map((i) => i.order || 0))
    let n = 0
    for (const src of sources) {
      const item = this.buildItem(src, opts)
      if (!item) continue
      const dup = this.findDuplicate(item)
      if (dup && !opts.allowDuplicate) {
        duplicates.push({ id: dup.id, url: item.url || item.magnet, filename: dup.filename })
        continue
      }
      item.order = order + (++n)
      const mode = opts.start || (this.settings.autoStart ? 'now' : 'paused')
      if (mode === 'schedule') { item.status = 'scheduled'; item.scheduled = true } else if (mode === 'paused') item.status = 'paused'
      else item.status = 'queued'
      if (mode === 'now') item._priority = true
      this.items.push(item)
      this.emit('activity', 'added', item)
      added.push(item.id)
    }
    if (added.length) {
      this.markDirty()
      this.pump()
      this.emitState(true)
    }
    return { added, duplicates }
  }

  /** Per-site rules: default connections, speed limit and folder for a host. */
  siteRuleFor (url) {
    let host
    try { host = new URL(url).hostname.toLowerCase() } catch { return null }
    const rules = (this.settings.siteRules || []).filter((r) => r && r.host && r.enabled !== false)
    // Most specific (longest) host wins.
    rules.sort((a, b) => b.host.length - a.host.length)
    return rules.find((r) => {
      const h = String(r.host).toLowerCase().replace(/^\*?\./, '')
      return host === h || host.endsWith('.' + h)
    }) || null
  }

  buildItem (src, opts) {
    if (src.kind === 'url') {
      const rule = this.siteRuleFor(src.value)
      if (rule) {
        opts = {
          ...opts,
          connections: opts.connections || rule.connections || null,
          speedLimit: opts.speedLimit || rule.speedLimit || 0,
          dir: opts.dir || rule.dir || null
        }
      }
    }
    const base = {
      id: uid(),
      addedAt: Date.now(),
      downloaded: 0,
      size: -1,
      status: 'queued',
      dir: opts.dir || null,
      referer: opts.referer || null,
      cookies: opts.cookies || null,
      cookieJar: opts.cookieJar || null,
      headers: opts.headers || null,
      speedLimit: opts.speedLimit || 0,
      openWhenDone: !!opts.openWhenDone,
      error: null
    }
    if (src.kind === 'torrent-file') {
      const file = src.value
      const stored = path.join(this.dataDir, 'torrents', `import-${base.id}.torrent`)
      fs.mkdirSync(path.dirname(stored), { recursive: true })
      fs.copyFileSync(file, stored)
      return { ...base, type: 'torrent', torrentFile: stored, filename: path.basename(file, '.torrent'), category: 'Torrents', autoSelect: !!opts.autoSelectFiles }
    }
    const url = src.value
    if (isMagnet(url)) {
      return { ...base, type: 'torrent', magnet: url, infoHash: magnetInfoHash(url), filename: magnetName(url) || 'Magnet link', category: 'Torrents', autoSelect: !!opts.autoSelectFiles }
    }
    if (isFtpUrl(url)) {
      const filename = opts.filename ? sanitizeFilename(opts.filename) : null
      return {
        ...base,
        type: 'ftp',
        url,
        filename,
        connections: opts.connections || null,
        checksum: opts.checksum && opts.checksum.value ? opts.checksum : null,
        auth: opts.auth || null,
        segments: [],
        category: categoryFor(filename || filenameFromUrl(url) || '')
      }
    }
    if (!isHttpUrl(url)) return null
    if (/\.torrent(\?|$)/i.test(url) && opts.torrentAsFile !== true) {
      return { ...base, type: 'torrent', url, filename: (filenameFromUrl(url) || 'torrent').replace(/\.torrent$/i, ''), category: 'Torrents', autoSelect: !!opts.autoSelectFiles }
    }
    // HLS/DASH streams always go through yt-dlp, which joins the pieces into one file.
    const wantsMedia = opts.media || isStreamUrl(url) || (this.settings.mediaAutoDetect && isMediaSite(url) && opts.forceHttp !== true)
    if (wantsMedia) {
      const media = typeof opts.media === 'object' && opts.media ? opts.media : { quality: this.settings.mediaQuality }
      return { ...base, type: 'media', url, media, filename: opts.title || url, title: opts.title || null }
    }
    const filename = opts.filename ? sanitizeFilename(opts.filename) : null
    return {
      ...base,
      type: 'http',
      url,
      filename,
      connections: opts.connections || null,
      checksum: opts.checksum && opts.checksum.value ? opts.checksum : null,
      auth: opts.auth || null,
      segments: [],
      category: filename ? categoryFor(filename) : categoryFor(filenameFromUrl(url) || '')
    }
  }

  findDuplicate (item) {
    return this.items.find((i) => {
      if (item.infoHash && i.infoHash === item.infoHash) return true
      if (item.url && i.url === item.url && i.type === item.type && i.status !== 'completed') return true
      return false
    })
  }

  // ---------- queue ----------

  activeCount () {
    let n = 0
    for (const task of this.tasks.values()) if (ACTIVE.has(task.item.status) && task.item.status !== 'awaiting-selection') n++
    return n
  }

  pump () {
    const max = Math.max(1, this.settings.maxConcurrent || 3)
    let free = max - this.activeCount()
    const queued = this.items
      .filter((i) => i.status === 'queued' && !this.tasks.has(i.id))
      .sort((a, b) => (b._priority ? 1 : 0) - (a._priority ? 1 : 0) || a.order - b.order)
    for (const item of queued) {
      if (free <= 0) break
      this.startTask(item)
      free--
    }
    this.checkQueueFinished()
  }

  startTask (item) {
    if (this.tasks.has(item.id)) return
    const ctx = this.taskContext()
    const Cls = item.type === 'torrent' ? TorrentDownload : item.type === 'media' ? MediaDownload : item.type === 'ftp' ? FtpDownload : HttpDownload
    const task = new Cls(item, ctx)
    this.tasks.set(item.id, task)
    delete item._priority
    item._wasActive = true
    this.hadActivity = true
    const cleanup = () => {
      if (this.tasks.get(item.id) === task && !(item.type === 'torrent' && item.status === 'seeding')) {
        this.tasks.delete(item.id)
      }
      if (!task._shuttingDown) item._wasActive = false
      this.markDirty()
      this.emitState(true)
      if (!task._shuttingDown) setImmediate(() => this.pump())
    }
    task.on('update', () => { this.markDirty() })
    task.on('meta', () => { this.markDirty(); this.emitState(true) })
    task.on('select-files', () => {
      this.emit('select-files', { id: item.id, name: item.filename, files: item.files, size: item.totalSize })
      setImmediate(() => this.pump()) // waiting for user input does not hold a slot
    })
    task.on('done', () => {
      item.autoRetries = 0
      if (!item.statsCounted) {
        item.statsCounted = true
        this.stats.fileDone(item)
      }
      this.emit('item-done', item)
      if (item.status === 'seeding') {
        this.markDirty()
        this.emitState(true)
        setImmediate(() => this.pump())
      } else cleanup()
    })
    task.on('failed', (err) => {
      item.failedAt = Date.now()
      // Stay quiet about failures that will be retried automatically.
      const willRetry = item.retryable && this.settings.autoRetry && (item.autoRetries || 0) < this.settings.autoRetryMax
      this.emit('activity', 'failed', item, (err?.message || item.error || 'Failed') + (willRetry ? ' — will retry' : ''))
      if (!willRetry) this.emit('item-failed', item, err)
      cleanup()
    })
    task.on('stopped', cleanup)
    Promise.resolve(task.start()).catch((err) => {
      item.status = 'error'
      item.error = err.message
      cleanup()
    })
  }

  checkQueueFinished () {
    if (!this.hadActivity) return
    const busy = this.items.some((i) => ACTIVE.has(i.status) || i.status === 'queued')
    if (!busy) {
      this.hadActivity = false
      this.emit('queue-finished')
    }
  }

  // ---------- user actions ----------

  resume (ids) {
    for (const id of ids) {
      const item = this.get(id)
      if (!item) continue
      if (this.tasks.has(id) && item.status !== 'queued') continue
      if (item.status === 'completed') {
        if (item.type === 'torrent') { item.status = 'queued'; item._priority = true; this.startTask(item) }
        continue
      }
      item.status = 'queued'
      item.error = null
      item.autoRetries = 0
      item._priority = true
    }
    this.markDirty()
    this.pump()
    this.emitState(true)
  }

  pause (ids) {
    for (const id of ids) {
      const item = this.get(id)
      if (!item) continue
      const task = this.tasks.get(id)
      if (task) task.pause()
      else if (['queued', 'scheduled', 'error'].includes(item.status)) item.status = 'paused'
    }
    this.markDirty()
    this.emitState(true)
  }

  resumeAll () { this.resume(this.items.filter((i) => ['paused', 'error', 'scheduled'].includes(i.status)).map((i) => i.id)) }
  pauseAll () { this.pause(this.items.filter((i) => ACTIVE.has(i.status) || i.status === 'queued' || i.status === 'seeding').map((i) => i.id)) }

  async remove (ids, deleteFiles = false) {
    for (const id of ids) {
      const item = this.get(id)
      if (!item) continue
      const task = this.tasks.get(id)
      if (task) {
        task._shuttingDown = true
        task.pause()
        this.tasks.delete(id)
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
      this.items = this.items.filter((i) => i.id !== id)
      try {
        if (item.tempPath) await fs.promises.rm(item.tempPath, { force: true })
        if (deleteFiles && item.path && fs.existsSync(item.path)) await this.trash(item.path)
        if (item.type === 'torrent' && item.torrentFile && item.torrentFile.startsWith(this.dataDir)) await fs.promises.rm(item.torrentFile, { force: true })
      } catch (err) {
        this.log('delete failed: ' + err.message)
      }
    }
    this.markDirty()
    this.pump()
    this.emitState(true)
  }

  async redownload (id) {
    const item = this.get(id)
    if (!item) return
    const task = this.tasks.get(id)
    if (task) { task._shuttingDown = true; task.pause(); this.tasks.delete(id) }
    if (item.tempPath) await fs.promises.rm(item.tempPath, { force: true }).catch(() => {})
    Object.assign(item, { status: 'queued', downloaded: 0, segments: [], error: null, completedAt: null, _priority: true })
    if (item.type === 'http' || item.type === 'ftp') { item.path = null; item.tempPath = null; item.size = -1 }
    if (item.type === 'torrent') { item.uploaded = 0; item.uploadedBase = 0 }
    this.markDirty()
    this.pump()
  }

  refreshUrl (id, url) {
    const item = this.get(id)
    if (!item || !(isHttpUrl(url) || isFtpUrl(url))) return false
    item.url = url
    item.error = null
    this.markDirty()
    return true
  }

  setItemOptions (id, patch) {
    const item = this.get(id)
    if (!item) return
    if ('speedLimit' in patch) {
      item.speedLimit = Math.max(0, Number(patch.speedLimit) || 0)
      const task = this.tasks.get(id)
      task?.setSpeedLimit?.(item.speedLimit)
    }
    if ('connections' in patch) {
      item.connections = Math.max(1, Math.min(32, Number(patch.connections) || 8))
      const task = this.tasks.get(id)
      if (task?.fillConnections) task.fillConnections()
    }
    if ('checksum' in patch) item.checksum = patch.checksum
    if ('ratioLimit' in patch) item.ratioLimit = Number(patch.ratioLimit)
    if ('uploadLimit' in patch) item.uploadLimit = Math.max(0, Number(patch.uploadLimit) || 0)
    if ('seedTimeLimit' in patch) item.seedTimeLimit = patch.seedTimeLimit == null ? undefined : Math.max(0, Number(patch.seedTimeLimit) || 0)
    if ('sequential' in patch) {
      item.sequential = !!patch.sequential
      this.tasks.get(id)?.setSequential?.(item.sequential)
    }
    if ('tags' in patch) item.tags = [...new Set((Array.isArray(patch.tags) ? patch.tags : String(patch.tags || '').split(',')).map((t) => String(t).trim().slice(0, 30)).filter(Boolean))].slice(0, 12)
    this.markDirty()
    this.emitState(true)
  }

  selectFiles (id, indexes) {
    const task = this.tasks.get(id)
    const item = this.get(id)
    if (!item) return
    if (task && task.setSelection) task.setSelection(indexes)
    else if (item.files) {
      const set = new Set(indexes)
      item.files.forEach((f) => { f.selected = set.has(f.index) })
      item.selectionDone = true
      item.size = item.files.filter((f) => f.selected).reduce((s, f) => s + f.length, 0)
    }
    this.markDirty()
    this.pump()
  }

  /** Drag and drop: put ids just before (or after) another download in the queue. */
  moveTo (ids, targetId, after = false) {
    const sel = new Set(ids)
    if (sel.has(targetId)) return
    const sorted = [...this.items].sort((a, b) => a.order - b.order)
    const picked = sorted.filter((i) => sel.has(i.id))
    const rest = sorted.filter((i) => !sel.has(i.id))
    let at = rest.findIndex((i) => i.id === targetId)
    if (at < 0 || !picked.length) return
    if (after) at++
    const out = [...rest.slice(0, at), ...picked, ...rest.slice(at)]
    out.forEach((i, n) => { i.order = n + 1 })
    this.markDirty()
    this.emitState(true)
    this.pump()
  }

  /**
   * Move downloads to another folder: finished files are moved on disk, ones not
   * started yet will save there. Returns { moved, skipped, errors }.
   */
  async relocate (ids, dir) {
    const out = { moved: 0, skipped: 0, errors: [] }
    if (!dir) return out
    await fs.promises.mkdir(dir, { recursive: true })
    for (const id of ids) {
      const item = this.get(id)
      if (!item) continue
      try {
        if (item.status === 'completed' && item.type !== 'torrent' && item.path) {
          if (path.dirname(item.path).toLowerCase() === path.resolve(dir).toLowerCase()) continue
          if (!fs.existsSync(item.path)) throw new Error('the file is no longer there')
          const target = uniqueTarget(path.join(dir, path.basename(item.path)))
          try { await fs.promises.rename(item.path, target) } catch (err) {
            if (err.code !== 'EXDEV') throw err
            await fs.promises.copyFile(item.path, target)
            await fs.promises.rm(item.path, { force: true })
          }
          item.path = target
          item.filename = path.basename(target)
          item.dir = dir
          out.moved++
        } else if (!item.path && !item.tempPath && !this.tasks.has(id) && item.type !== 'torrent') {
          item.dir = dir
          out.moved++
        } else out.skipped++
      } catch (err) {
        out.errors.push(`${item.filename}: ${err.message}`)
      }
    }
    this.markDirty()
    this.emitState(true)
    return out
  }

  /** Rename a download's file. Returns an error message, or null. */
  async rename (id, name) {
    const item = this.get(id)
    if (!item) return 'Download not found'
    const clean = sanitizeFilename(String(name || '').trim())
    if (!clean) return 'Enter a file name'
    if (item.type === 'torrent') return 'Torrents keep the names chosen by their creator'
    const done = item.status === 'completed'
    if (item.type === 'media' && !done) return 'Video downloads can be renamed once they finish'
    if (!item.path) {
      // Not started yet: the name is used when the download begins.
      item.filename = clean
    } else {
      const target = path.join(path.dirname(item.path), clean)
      if (target === item.path) return null
      if (fs.existsSync(target) || this.takenPaths(item.id).has(target)) return 'A file with that name already exists'
      if (done) {
        if (!fs.existsSync(item.path)) return 'The file is no longer there'
        await fs.promises.rename(item.path, target)
      }
      // In progress: the finished file is moved to the new name at the end.
      item.path = target
      item.filename = clean
    }
    item.category = categoryFor(clean)
    this.markDirty()
    this.emitState(true)
    return null
  }

  move (ids, direction) {
    const sorted = [...this.items].sort((a, b) => a.order - b.order)
    const sel = new Set(ids)
    if (direction === 'top' || direction === 'bottom') {
      const picked = sorted.filter((i) => sel.has(i.id))
      const rest = sorted.filter((i) => !sel.has(i.id))
      const out = direction === 'top' ? [...picked, ...rest] : [...rest, ...picked]
      out.forEach((i, n) => { i.order = n + 1 })
    } else {
      const list = direction === 'up' ? sorted : sorted.reverse()
      for (let n = 1; n < list.length; n++) {
        if (sel.has(list[n].id) && !sel.has(list[n - 1].id)) {
          const t = list[n].order
          list[n].order = list[n - 1].order
          list[n - 1].order = t
          ;[list[n], list[n - 1]] = [list[n - 1], list[n]]
        }
      }
    }
    this.markDirty()
    this.emitState(true)
  }

  clearCompleted () {
    this.items = this.items.filter((i) => i.status !== 'completed')
    this.markDirty()
    this.emitState(true)
  }

  // ---------- automatic retry ----------

  /**
   * Requeue downloads that failed for a temporary reason (network drop,
   * server error). `now` skips the wait, e.g. when the network comes back.
   */
  retryFailed (now = false) {
    const s = this.settings
    if (!s.autoRetry) return 0
    const wait = Math.max(0.25, s.autoRetryMinutes || 2) * 60000
    let n = 0
    for (const item of this.items) {
      if (item.status !== 'error' || !item.retryable || this.tasks.has(item.id)) continue
      if ((item.autoRetries || 0) >= (s.autoRetryMax ?? 5)) continue
      if (!now && Date.now() - (item.failedAt || 0) < wait) continue
      item.autoRetries = (item.autoRetries || 0) + 1
      this.emit('activity', 'retry', item, `Retry ${item.autoRetries} of ${s.autoRetryMax ?? 5}`)
      item.status = 'queued'
      item.error = null
      n++
    }
    if (n) {
      this.log(`auto-retry: requeued ${n} download(s)`)
      this.markDirty()
      this.pump()
      this.emitState(true)
    }
    return n
  }

  // ---------- scheduler ----------

  inScheduleWindow (now = new Date()) {
    const s = this.settings.scheduler
    const toMin = (hhmm) => { const [h, m] = String(hhmm || '0:0').split(':').map(Number); return h * 60 + (m || 0) }
    const cur = now.getHours() * 60 + now.getMinutes()
    const a = toMin(s.start)
    const b = toMin(s.stop)
    const day = now.getDay()
    if (a === b) return s.days.includes(day)
    if (a < b) return s.days.includes(day) && cur >= a && cur < b
    // Window crosses midnight: belongs to the day it started.
    if (cur >= a) return s.days.includes(day)
    return s.days.includes((day + 6) % 7) && cur < b
  }

  checkScheduler () {
    const s = this.settings.scheduler
    if (!s || !s.enabled) return
    const inside = this.inScheduleWindow()
    if (inside) {
      let changed = false
      for (const i of this.items) {
        if (i.status === 'scheduled') { i.status = 'queued'; changed = true }
      }
      if (changed) { this.log('scheduler: starting scheduled downloads'); this.markDirty(); this.pump() }
    } else {
      const ids = this.items.filter((i) => i.scheduled && (ACTIVE.has(i.status) || i.status === 'queued')).map((i) => i.id)
      if (ids.length) {
        this.log('scheduler: stopping scheduled downloads')
        for (const id of ids) {
          const item = this.get(id)
          const task = this.tasks.get(id)
          if (task) {
            task.once('stopped', () => { item.status = 'scheduled' })
            task.pause()
          } else item.status = 'scheduled'
        }
        this.markDirty()
      }
    }
  }

  setScheduled (ids, on) {
    for (const id of ids) {
      const item = this.get(id)
      if (!item || item.status === 'completed') continue
      item.scheduled = !!on
      if (on && !this.tasks.has(id) && ['paused', 'queued', 'error'].includes(item.status)) item.status = 'scheduled'
    }
    this.markDirty()
    this.checkScheduler()
    this.emitState(true)
  }

  // ---------- state ----------

  /** Keep at most torrentMaxSeeding torrents seeding; the longest-running stop first. */
  enforceSeedQueue () {
    const max = Number(this.settings.torrentMaxSeeding) || 0
    if (!max) return
    const seeding = [...this.tasks.values()].filter((t) => t.item.status === 'seeding' && t.stopSeeding).sort((a, b) => (a.item.seedingSince || 0) - (b.item.seedingSince || 0))
    for (let i = 0; i < seeding.length - max; i++) seeding[i].stopSeeding()
  }

  setFilePriority (id, index, priority) {
    const task = this.tasks.get(id)
    const item = this.get(id)
    if (!item || item.type !== 'torrent') return
    if (task?.setFilePriority) task.setFilePriority(index, priority)
    else if (item.files?.[index] && ['high', 'normal', 'low'].includes(priority)) item.files[index].priority = priority
    this.markDirty()
  }

  banPeer (id, address) {
    this.tasks.get(id)?.banPeer?.(address)
    this.markDirty()
  }

  tick () {
    for (const task of this.tasks.values()) task.tick?.()
    this.enforceSeedQueue()
    this.countTraffic()
    this.emitState(false)
  }

  /** Feed bytes moved since the last tick into the statistics. */
  countTraffic () {
    let up = 0
    let speed = 0
    for (const task of this.tasks.values()) {
      const item = task.item
      const now = item.downloaded || 0
      // First sight (or a restart from zero): set the baseline without counting.
      if (item._counted === undefined || now < item._counted) item._counted = now
      else if (now > item._counted) {
        this.stats.addBytes(now - item._counted)
        item._counted = now
      }
      const st = task.stats
      speed += st.speed || 0
      up += st.uploadSpeed || 0
    }
    this.stats.addUpload(up * 0.5)
    this.stats.sample(speed, 0.5)
  }

  totals () {
    let down = 0
    let up = 0
    let active = 0
    let progressSum = 0
    let sizeSum = 0
    for (const task of this.tasks.values()) {
      const st = task.stats
      down += st.speed || 0
      up += st.uploadSpeed || 0
      if (ACTIVE.has(task.item.status)) {
        active++
        if (task.item.size > 0) { progressSum += task.item.downloaded; sizeSum += task.item.size }
      }
    }
    return { down, up, active, progress: sizeSum ? progressSum / sizeSum : -1 }
  }

  snapshot () {
    return this.items.map((i) => snapshotOf(i, this.tasks.get(i.id)))
  }

  emitState (full) {
    // The list is built only if a listener asks for it: nothing is drawn while the window is hidden.
    const self = this
    let items = null
    this.emit('state', { get items () { return items || (items = self.snapshot()) }, totals: this.totals(), full })
  }

  details (id) {
    const item = this.get(id)
    if (!item) return null
    const task = this.tasks.get(id)
    const d = { ...snapshotOf(item, task) }
    if (item.type === 'http' || item.type === 'ftp') {
      d.segments = (item.segments || []).map((s) => ({ start: s.start, end: s.end, pos: s.pos, active: !!(task && ((task.active && task.active.has(s)) || (task.clients && task.clients.has(s)))) }))
      d.finalUrl = item.finalUrl
      d.mime = item.mime
      d.checksum = item.checksum
      d.referer = item.referer
      d.connectionsSetting = item.connections || this.settings.connections
    }
    if (item.type === 'torrent') {
      d.files = item.files || []
      d.infoHash = item.infoHash
      d.peerList = task?.peerList ? task.peerList() : []
      d.totalSize = item.totalSize
      d.ratio = item.size > 0 ? (item.uploaded || 0) / item.size : 0
      d.magnet = item.magnet
      d.selectionDone = !!item.selectionDone
      d.pieces = task?.pieceMap ? task.pieceMap() : []
      d.health = task?.health ? task.health() : null
      d.trackers = task?.trackers ? task.trackers() : []
      d.seedTimeLimit = item.seedTimeLimit
      d.ratioLimit = item.ratioLimit
      d.uploadLimit = item.uploadLimit || 0
      d.seedingSince = item.seedingSince || null
    }
    d.sequential = !!item.sequential
    d.tags = item.tags || []
    if (item.type === 'media') d.media = item.media
    return d
  }
}
