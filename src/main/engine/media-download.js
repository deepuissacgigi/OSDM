import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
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
    const local = path.join(this.binDir, 'ffmpeg.exe')
    if (fs.existsSync(local)) return local
    return findOnPath('ffmpeg.exe') || findOnPath('ffmpeg')
  }

  version () {
    const bin = this.ytdlp
    if (!bin) return Promise.resolve(null)
    return new Promise((resolve) => {
      execFile(bin, ['--version'], { timeout: 15000, windowsHide: true }, (err, out) => resolve(err ? null : String(out).trim()))
    })
  }

  /** Download the official yt-dlp.exe release from GitHub. */
  async installYtdlp (onProgress) {
    await fs.promises.mkdir(this.binDir, { recursive: true })
    const target = path.join(this.binDir, 'yt-dlp.exe')
    const tmp = target + '.download'
    const s = this.getSettings()
    const { res } = await httpRequest('https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe', {
      proxy: s.proxyEnabled ? s.proxy : null,
      timeout: 60000
    })
    if (res.statusCode !== 200) { res.resume(); throw new Error(`GitHub responded ${res.statusCode}`) }
    const total = Number(res.headers['content-length']) || 0
    let got = 0
    const out = fs.createWriteStream(tmp)
    for await (const chunk of res) {
      got += chunk.length
      if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve))
      onProgress?.(got, total)
    }
    await new Promise((resolve, reject) => out.end((err) => err ? reject(err) : resolve()))
    await fs.promises.rename(tmp, target)
    return target
  }

  /** Run yt-dlp -J to list title / formats for a URL. */
  probe (url) {
    const bin = this.ytdlp
    if (!bin) return Promise.reject(new Error('yt-dlp is not installed'))
    return new Promise((resolve, reject) => {
      execFile(bin, ['-J', '--no-playlist', '--no-warnings', url], { timeout: 60000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, out, errOut) => {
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

  buildArgs (dir) {
    const item = this.item
    const media = item.media || {}
    const tools = this.ctx.mediaTools
    const ffmpeg = tools.ffmpeg
    const q = media.quality || this.settings.mediaQuality || 'best'
    const args = [
      '--newline', '--no-colors', '--progress',
      '--progress-template', 'download:OSDMP %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s',
      '--print', 'after_move:OSDMF %(filepath)s',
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
    if (media.subtitles) args.push('--write-subs', '--sub-langs', 'en.*,live_chat-', '--embed-subs')
    if (item.referer) args.push('--referer', item.referer)
    if (this.settings.userAgent) args.push('--user-agent', this.settings.userAgent)
    if (this.settings.proxyEnabled && this.settings.proxy) args.push('--proxy', /^\w+:\/\//.test(this.settings.proxy) ? this.settings.proxy : 'http://' + this.settings.proxy)
    const limit = item.speedLimit || this.settings.speedLimit
    if (limit > 0) args.push('-r', String(limit))
    if (this.settings.mediaCookiesBrowser) args.push('--cookies-from-browser', this.settings.mediaCookiesBrowser)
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

    const args = this.buildArgs(dir)
    const proc = spawn(bin, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })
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
