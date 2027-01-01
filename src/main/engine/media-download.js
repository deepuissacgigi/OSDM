import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import crypto from 'node:crypto'
import { httpRequest } from './http-client.js'

const MEDIA_HOSTS = [
  'youtube.com', 'youtu.be', 'vimeo.com', 'dailymotion.com', 'twitch.tv', 'x.com', 'twitter.com',
  'tiktok.com', 'instagram.com', 'facebook.com', 'fb.watch', 'soundcloud.com', 'reddit.com',
  'bilibili.com', 'bandcamp.com', 'rumble.com', 'odysee.com', 'streamable.com', 'mixcloud.com',
  'vk.com', 'ok.ru', 'nicovideo.jp', 'ted.com', 'kick.com'
]

export function isMediaSite (url) {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return MEDIA_HOSTS.some((h) => host === h || host.endsWith('.' + h))
  } catch {
    return false
  }
}

/** Direct HLS (.m3u8) or DASH (.mpd) stream addresses. */
export function isStreamUrl (url) {
  try { return /\.(m3u8|mpd)$/i.test(new URL(url).pathname) } catch { return false }
}

/** Cookies in the Netscape cookies.txt format that yt-dlp reads. */
export function netscapeCookies (jar) {
  const lines = ['# Netscape HTTP Cookie File']
  for (const c of jar || []) {
    const domain = c.hostOnly ? c.domain.replace(/^\./, '') : (c.domain.startsWith('.') ? c.domain : '.' + c.domain)
    lines.push([domain, c.hostOnly ? 'FALSE' : 'TRUE', c.path || '/', c.secure ? 'TRUE' : 'FALSE', String(Math.max(0, Math.floor(c.expires || 0))), c.name, c.value].join('\t'))
  }
  return lines.join('\n') + '\n'
}

/** SHA-256 for one file from a sha256sum-style list ("<hash>  <name>"). */
export function checksumFor (sums, name) {
  for (const line of String(sums).split(/\r?\n/)) {
    const m = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line.trim())
    if (m && path.basename(m[2].trim()) === name) return m[1]
  }
  return null
}

export function findOnPath (exe) {
  const dirs = (process.env.PATH || '').split(path.delimiter)
  for (const d of dirs) {
    const p = path.join(d, exe)
    if (d && fs.existsSync(p)) return p
  }
  return null
}

/** Locates and installs the yt-dlp / ffmpeg helper binaries. */
export class MediaTools {
  constructor ({ binDir, settings, log }) {
    this.binDir = binDir
    this.getSettings = settings
    this.log = log
  }

  get ytdlp () {
    const s = this.getSettings()
    if (s.ytdlpPath && fs.existsSync(s.ytdlpPath)) return s.ytdlpPath
    const local = path.join(this.binDir, 'yt-dlp.exe')
    if (fs.existsSync(local)) return local
    return findOnPath('yt-dlp.exe') || findOnPath('yt-dlp')
  }

  get ffmpeg () {
    const s = this.getSettings()
    if (s.ffmpegPath && fs.existsSync(s.ffmpegPath)) return s.ffmpegPath
    for (const local of [path.join(this.binDir, 'ffmpeg', 'ffmpeg.exe'), path.join(this.binDir, 'ffmpeg.exe')]) {
      if (fs.existsSync(local)) return local
    }
    return findOnPath('ffmpeg.exe') || findOnPath('ffmpeg')
  }

  version () {
    const bin = this.ytdlp
    if (!bin) return Promise.resolve(null)
    return new Promise((resolve) => {
      execFile(bin, ['--version'], { timeout: 15000, windowsHide: true }, (err, out) => resolve(err ? null : String(out).trim()))
    })
  }

  /** yt-dlp.exe that this app installed (and may update). */
  get ytdlpManaged () {
    const s = this.getSettings()
    const local = path.join(this.binDir, 'yt-dlp.exe')
    return !(s.ytdlpPath && fs.existsSync(s.ytdlpPath)) && fs.existsSync(local)
  }

  get ffmpegManaged () {
    return fs.existsSync(path.join(this.binDir, 'ffmpeg', 'ffmpeg.exe'))
  }

  get requestOpts () {
    const s = this.getSettings()
    return { proxy: s.proxyEnabled ? s.proxy : null, timeout: 60000 }
  }

  /** Fetch a small text file (checksums, API answers). */
  async fetchText (url, headers = {}) {
    const { res } = await httpRequest(url, { ...this.requestOpts, headers: { 'User-Agent': 'OSDM', ...headers } })
    if (res.statusCode !== 200) { res.resume(); throw new Error(`${new URL(url).hostname} responded ${res.statusCode}`) }
    let text = ''
    res.setEncoding('utf8')
    for await (const chunk of res) text += chunk
    return text
  }

  /** Download url to target, checking its SHA-256 against the published one. */
  async fetchVerified (url, target, sha256, onProgress) {
    await fs.promises.mkdir(path.dirname(target), { recursive: true })
    const tmp = target + '.download'
    const { res } = await httpRequest(url, this.requestOpts)
    if (res.statusCode !== 200) { res.resume(); throw new Error(`GitHub responded ${res.statusCode}`) }
    const total = Number(res.headers['content-length']) || 0
    const hash = crypto.createHash('sha256')
    let got = 0
    const out = fs.createWriteStream(tmp)
    try {
      for await (const chunk of res) {
        got += chunk.length
        hash.update(chunk)
        if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve))
        onProgress?.(got, total)
      }
      await new Promise((resolve, reject) => out.end((err) => err ? reject(err) : resolve()))
    } catch (err) {
      out.destroy()
      await fs.promises.rm(tmp, { force: true })
      throw err
    }
    const digest = hash.digest('hex')
    if (sha256 && digest.toLowerCase() !== sha256.toLowerCase()) {
      await fs.promises.rm(tmp, { force: true })
      throw new Error('The download did not match its published checksum, so it was not installed')
    }
    await fs.promises.rm(target, { force: true })
    await fs.promises.rename(tmp, target)
    return target
  }

  /** Download the official yt-dlp.exe release from GitHub. */
  async installYtdlp (onProgress) {
    const base = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/'
    const sums = await this.fetchText(base + 'SHA2-256SUMS')
    const sha = checksumFor(sums, 'yt-dlp.exe')
    if (!sha) throw new Error('Could not find the published checksum for yt-dlp.exe')
    return this.fetchVerified(base + 'yt-dlp.exe', path.join(this.binDir, 'yt-dlp.exe'), sha, onProgress)
  }

  /** Newest yt-dlp version on GitHub, e.g. "2026.12.01". */
  async latestYtdlp () {
    const j = JSON.parse(await this.fetchText('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest', { Accept: 'application/vnd.github+json' }))
    return String(j.tag_name || '').replace(/^v/, '')
  }

  /** Update yt-dlp if this app installed it and a newer one exists. Returns the new version or null. */
  async updateYtdlp () {
    if (!this.ytdlpManaged) return null
    const [current, latest] = await Promise.all([this.version(), this.latestYtdlp()])
    if (!latest || current === latest) return null
    await this.installYtdlp()
    return latest
  }

  /** Download ffmpeg + ffprobe (yt-dlp's own Windows builds) into binDir/ffmpeg. */
  async installFfmpeg (onProgress, tar) {
    if (!tar) throw new Error('Windows tar.exe was not found')
    const base = 'https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/'
    const name = 'ffmpeg-master-latest-win64-gpl-shared.zip'
    const sha = checksumFor(await this.fetchText(base + 'checksums.sha256'), name)
    if (!sha) throw new Error('Could not find the published checksum for ffmpeg')
    const zip = path.join(this.binDir, name)
    const work = path.join(this.binDir, 'ffmpeg-unpack')
    const dest = path.join(this.binDir, 'ffmpeg')
    try {
      await this.fetchVerified(base + name, zip, sha, onProgress)
      await fs.promises.rm(work, { recursive: true, force: true })
      await fs.promises.mkdir(work, { recursive: true })
      await new Promise((resolve, reject) => {
        execFile(tar, ['-xf', zip, '-C', work], { windowsHide: true }, (err, _o, e) => err ? reject(new Error(String(e || err.message).trim())) : resolve())
      })
      const top = (await fs.promises.readdir(work))[0]
      const bin = path.join(work, top || '', 'bin')
      if (!fs.existsSync(path.join(bin, 'ffmpeg.exe'))) throw new Error('ffmpeg.exe was not in the download')
      await fs.promises.rm(dest, { recursive: true, force: true })
      await fs.promises.rename(bin, dest)
      return path.join(dest, 'ffmpeg.exe')
    } finally {
      await fs.promises.rm(work, { recursive: true, force: true }).catch(() => {})
      await fs.promises.rm(zip, { force: true }).catch(() => {})
    }
  }

  /** Run yt-dlp -J to list title / formats for a URL. */
  probe (url) {
    const bin = this.ytdlp
    if (!bin) return Promise.reject(new Error('yt-dlp is not installed'))
    return new Promise((resolve, reject) => {
      execFile(bin, ['-J', '--no-playlist', '--no-warnings', '--', url], { timeout: 60000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, out, errOut) => {
        if (err) return reject(new Error(String(errOut || err.message).trim().split('\n').pop()))
        try {
          const j = JSON.parse(out)
          resolve({
            title: j.title,
            duration: j.duration,
            thumbnail: j.thumbnail,
            uploader: j.uploader,
            heights: [...new Set((j.formats || []).map((f) => f.height).filter(Boolean))].sort((a, b) => b - a)
          })
        } catch (e) { reject(e) }
      })
    })
  }
}

function parseRate (s) {
  const n = Number(s)
  return Number.isFinite(n) ? n : 0
}

/**
 * Download from video/audio sites through yt-dlp.
 * item.media = { quality: 'best'|'2160'|'1080'|'720'|'480'|'audio', playlist: bool, subtitles: bool }
 */
export class MediaDownload extends EventEmitter {
  constructor (item, ctx) {
    super()
    this.item = item
    this.ctx = ctx
    this.proc = null
    this.speed = 0
    this.stopped = false
  }

  get settings () { return this.ctx.settings }
  get stats () { return { speed: this.speed, connections: this.proc ? 1 : 0 } }

  buildArgs (dir, cookieFile = null) {
    const item = this.item
    const media = item.media || {}
    const tools = this.ctx.mediaTools
    const ffmpeg = tools.ffmpeg
    const q = media.quality || this.settings.mediaQuality || 'best'
    const args = [
      '--newline', '--no-colors', '--progress',
      '--progress-template', 'download:OSDMP %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s',
      '--print', 'after_move:OSDMF %(filepath)s',
      '--print', 'before_dl:OSDMT %(thumbnail)s',
      '--no-mtime',
      '-P', dir,
      '-o', media.playlist ? '%(playlist_title|playlist)s/%(playlist_index)03d - %(title).150B.%(ext)s' : '%(title).180B.%(ext)s',
      '--concurrent-fragments', String(Math.min(16, this.settings.connections || 8))
    ]
    if (!media.playlist) args.push('--no-playlist')
    if (ffmpeg) args.push('--ffmpeg-location', ffmpeg)
    if (q === 'audio') {
      if (ffmpeg) args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0')
      else args.push('-f', 'ba/b')
    } else if (ffmpeg) {
      const h = q === 'best' ? '' : `[height<=${q}]`
      args.push('-f', `bv*${h}+ba/b${h}`, '--merge-output-format', 'mp4')
    } else {
      // Without ffmpeg we can only take formats that already contain audio+video.
      const h = q === 'best' ? '' : `[height<=${q}]`
      args.push('-f', `b${h}/b`)
    }
    if (media.thumbnail && ffmpeg) args.push('--embed-thumbnail')
    if (media.subtitles) args.push('--write-subs', '--sub-langs', 'en.*,live_chat-', '--embed-subs')
    if (item.referer) args.push('--referer=' + item.referer)
    const ua = item.headers?.['User-Agent'] || this.settings.userAgent
    if (ua) args.push('--user-agent=' + ua)
    if (this.settings.proxyEnabled && this.settings.proxy) args.push('--proxy=' + (/^\w+:\/\//.test(this.settings.proxy) ? this.settings.proxy : 'http://' + this.settings.proxy))
    const limit = item.speedLimit || this.settings.speedLimit
    if (limit > 0) args.push('-r', String(limit))
    // Cookies from the extension (the page's sign-in) win over reading a browser profile.
    if (cookieFile) args.push('--cookies=' + cookieFile)
    else if (this.settings.mediaCookiesBrowser) args.push('--cookies-from-browser=' + this.settings.mediaCookiesBrowser)
    args.push('--', item.url)
    return args
  }

  async start () {
    const item = this.item
    this.stopped = false
    const bin = this.ctx.mediaTools.ytdlp
    if (!bin) {
      item.status = 'error'
      item.error = 'yt-dlp is not installed. Open Settings > Media to install it.'
      this.emit('update')
      this.emit('failed', new Error(item.error))
      return
    }
    const dir = item.dir || this.ctx.resolveDir(item, 'video.mp4')
    item.dir = dir
    await fs.promises.mkdir(dir, { recursive: true })
    if (!item.filename) item.filename = item.title || item.url
    item.status = 'connecting'
    item.error = null
    this.emit('update')

    let cookieFile = null
    if (item.cookieJar?.length) {
      const cdir = path.join(this.ctx.mediaTools.binDir, '..', 'cookies')
      await fs.promises.mkdir(cdir, { recursive: true })
      cookieFile = path.join(cdir, `${item.id}.txt`)
      await fs.promises.writeFile(cookieFile, netscapeCookies(item.cookieJar), { mode: 0o600 })
    }
    const args = this.buildArgs(dir, cookieFile)
    const proc = (this.ctx.spawn || spawn)(bin, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })
    this.proc = proc
    let lastErr = ''
    let partBase = 0 // bytes of already-finished parts (video + audio are separate files)
    let lastTotal = 0

    const onLine = (line) => {
      line = line.trim()
      if (!line) return
      if (line.startsWith('OSDMP ')) {
        const [, dl, total, est, speed] = line.split(' ')
        const t = parseRate(total) || parseRate(est)
        const d = parseRate(dl)
        if (t && lastTotal && t !== lastTotal && d < 1024 * 64) partBase += lastTotal
        if (t) lastTotal = t
        item.status = 'downloading'
        item.size = partBase + t
        item.downloaded = partBase + d
        this.speed = Math.round(parseRate(speed))
        return
      }
      if (line.startsWith('OSDMT ')) {
        const t = line.slice(6).trim()
        if (/^https?:\/\//.test(t)) item.thumbnail = t
        return
      }
      if (line.startsWith('OSDMF ')) {
        const file = line.slice(6).trim()
        item.path = file
        item.filename = path.basename(file)
        return
      }
      const dest = /^\[download\] Destination: (.+)$/.exec(line)
      if (dest && !item.path) {
        item.filename = path.basename(dest[1]).replace(/\.f\d+(\.\w+)$/, '$1')
        this.emit('update')
      }
      if (/^\[(Merger|ExtractAudio|VideoConvertor|FixupM3u8)\]/.test(line)) {
        item.status = 'processing'
        this.speed = 0
      }
      if (/^ERROR:/.test(line)) lastErr = line.replace(/^ERROR:\s*/, '')
      this.ctx.log?.(`[${item.id}] yt-dlp: ${line}`)
    }

    const splitter = (stream) => {
      let buf = ''
      stream.setEncoding('utf8')
      stream.on('data', (d) => {
        buf += d
        let i
        while ((i = buf.indexOf('\n')) >= 0) {
          onLine(buf.slice(0, i))
          buf = buf.slice(i + 1)
        }
      })
    }
    splitter(proc.stdout)
    splitter(proc.stderr)

    await new Promise((resolve) => {
      proc.on('error', (err) => { lastErr = err.message; resolve() })
      proc.on('close', (code) => {
        this.proc = null
        if (cookieFile) fs.promises.rm(cookieFile, { force: true }).catch(() => {})
        this.speed = 0
        if (this.stopped) {
          if (item.status !== 'queued') item.status = 'paused'
          this.emit('update')
          this.emit('stopped')
        } else if (code === 0) {
          item.status = 'completed'
          item.completedAt = Date.now()
          if (item.path && fs.existsSync(item.path)) item.size = item.downloaded = fs.statSync(item.path).size
          else item.downloaded = item.size
          this.emit('update')
          this.emit('done')
        } else {
          item.status = 'error'
          item.error = lastErr || `yt-dlp exited with code ${code}`
          item.retryable = /timed out|connection|network|temporar|HTTP Error 5\d\d|getaddrinfo/i.test(item.error)
          this.emit('update')
          this.emit('failed', new Error(item.error))
        }
        resolve()
      })
    })
  }

  pause () {
    this.stopped = true
    if (this.proc) {
      // Kill the whole tree (yt-dlp may have spawned ffmpeg).
      if (process.platform === 'win32') execFile('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { windowsHide: true }, () => {})
      else this.proc.kill('SIGTERM')
    } else {
      this.emit('stopped')
    }
  }
}
