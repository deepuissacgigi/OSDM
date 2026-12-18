import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function uid () {
  return Date.now().toString(36) + crypto.randomBytes(5).toString('hex')
}

export const CATEGORIES = {
  Compressed: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'iso', 'img', 'cab', 'lz', 'lzma'],
  Documents: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'txt', 'rtf', 'csv', 'epub', 'mobi', 'md', 'json', 'xml'],
  Music: ['mp3', 'flac', 'wav', 'aac', 'm4a', 'ogg', 'opus', 'wma', 'aiff', 'alac', 'mid'],
  Video: ['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'm4v', 'mpg', 'mpeg', '3gp', 'ts', 'm2ts', 'vob'],
  Programs: ['exe', 'msi', 'msix', 'appx', 'bat', 'cmd', 'apk', 'dmg', 'pkg', 'deb', 'rpm', 'appimage', 'jar'],
  Images: ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'svg', 'tif', 'tiff', 'ico', 'heic', 'avif', 'raw', 'psd']
}

export function categoryFor (filename) {
  const ext = path.extname(filename || '').slice(1).toLowerCase()
  for (const [cat, exts] of Object.entries(CATEGORIES)) {
    if (exts.includes(ext)) return cat
  }
  return 'Other'
}

const MIME_EXT = {
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
  'application/x-rar-compressed': 'rar',
  'application/vnd.rar': 'rar',
  'application/x-7z-compressed': '7z',
  'application/gzip': 'gz',
  'application/x-msdownload': 'exe',
  'application/x-msi': 'msi',
  'application/x-bittorrent': 'torrent',
  'application/json': 'json',
  'application/vnd.android.package-archive': 'apk',
  'audio/mpeg': 'mp3',
  'audio/flac': 'flac',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/x-matroska': 'mkv',
  'video/quicktime': 'mov',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'text/plain': 'txt',
  'text/html': 'html',
  'text/csv': 'csv'
}

export function extForMime (mime) {
  if (!mime) return ''
  return MIME_EXT[mime.split(';')[0].trim().toLowerCase()] || ''
}

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i

/** Make a string safe to use as a Windows file name. */
export function sanitizeFilename (name, fallback = 'download') {
  let n = String(name || '')
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '_')
    // Direction overrides make "invoice\u202Efdp.exe" look like a PDF.
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[. ]+$/, '')
    .trim()
  if (!n) n = fallback
  if (RESERVED.test(n)) n = '_' + n
  if (n.length > 200) {
    const ext = path.extname(n)
    n = n.slice(0, 200 - ext.length) + ext
  }
  return n
}

/** Parse Content-Disposition, preferring RFC 5987 filename*. */
export function filenameFromDisposition (header) {
  if (!header) return null
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header)
  if (star) {
    try {
      return decodeURIComponent(star[2].trim().replace(/^"|"$/g, ''))
    } catch { /* fall through */ }
  }
  const plain = /filename\s*=\s*("((?:\\.|[^"\\])*)"|[^;]+)/i.exec(header)
  if (plain) {
    let v = plain[2] !== undefined ? plain[2].replace(/\\(.)/g, '$1') : plain[1].trim()
    // Many servers send raw UTF-8 bytes in a latin1 header.
    try {
      const bytes = Buffer.from(v, 'latin1')
      const utf8 = bytes.toString('utf8')
      if (!utf8.includes('\ufffd')) v = utf8
    } catch { /* keep as is */ }
    return v
  }
  return null
}

export function filenameFromUrl (url) {
  try {
    const u = new URL(url)
    const last = u.pathname.split('/').filter(Boolean).pop()
    if (!last) return null
    return decodeURIComponent(last)
  } catch {
    return null
  }
}

/**
 * Return a path that does not exist yet ("file (1).ext", "file (2).ext"...).
 * `taken` is a Set of paths already reserved by other downloads.
 */
export function uniquePath (p, taken = new Set()) {
  const exists = (x) => taken.has(x.toLowerCase()) || fs.existsSync(x) || fs.existsSync(x + '.osdm')
  if (!exists(p)) return p
  const dir = path.dirname(p)
  const ext = path.extname(p)
  const base = path.basename(p, ext)
  for (let i = 1; i < 10000; i++) {
    const candidate = path.join(dir, `${base} (${i})${ext}`)
    if (!exists(candidate)) return candidate
  }
  return path.join(dir, `${base}-${uid()}${ext}`)
}

/** Expand batch patterns like http://x/img[001-120].jpg or [a-z]. */
export function expandBatchPattern (url, budget = { left: 5000 }) {
  const m = /\[(\d+)-(\d+)\]|\[([a-z])-([a-z])\]/i.exec(url)
  if (!m) { budget.left--; return [url] }
  const out = []
  if (m[1] !== undefined) {
    const width = m[1].length
    const a = parseInt(m[1], 10)
    const b = parseInt(m[2], 10)
    const step = a <= b ? 1 : -1
    for (let i = a; step > 0 ? i <= b : i >= b; i += step) {
      if (budget.left <= 0) break // [1-999][1-999] must not turn into a million links
      for (const x of expandBatchPattern(url.slice(0, m.index) + String(i).padStart(width, '0') + url.slice(m.index + m[0].length), budget)) out.push(x)
    }
  } else {
    const a = m[3].charCodeAt(0)
    const b = m[4].charCodeAt(0)
    for (let c = Math.min(a, b); c <= Math.max(a, b); c++) {
      if (budget.left <= 0) break
      for (const x of expandBatchPattern(url.slice(0, m.index) + String.fromCharCode(c) + url.slice(m.index + m[0].length), budget)) out.push(x)
    }
  }
  return out
}

export function isMagnet (s) {
  return /^magnet:\?/i.test(String(s || '').trim())
}

export function isHttpUrl (s) {
  return /^https?:\/\//i.test(String(s || '').trim())
}

/** Sliding-window speed meter (bytes / second). */
export class SpeedMeter {
  constructor (windowMs = 4000) {
    this.windowMs = windowMs
    this.samples = []
  }

  add (bytes) {
    const now = Date.now()
    const last = this.samples[this.samples.length - 1]
    if (last && now - last.t < 200) last.b += bytes
    else this.samples.push({ t: now, b: bytes })
    this._trim(now)
  }

  _trim (now) {
    while (this.samples.length && now - this.samples[0].t > this.windowMs) this.samples.shift()
  }

  get speed () {
    const now = Date.now()
    this._trim(now)
    if (!this.samples.length) return 0
    const total = this.samples.reduce((s, x) => s + x.b, 0)
    const span = Math.max(1000, now - this.samples[0].t)
    return Math.round((total * 1000) / span)
  }

  reset () { this.samples = [] }
}

export async function hashFile (file, algo) {
  const h = crypto.createHash(algo)
  await new Promise((resolve, reject) => {
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', resolve).on('error', reject)
  })
  return h.digest('hex')
}

/** Write JSON atomically (write temp file, then rename). */
export async function writeTextAtomic (file, text) {
  const tmp = file + '.tmp'
  await fs.promises.writeFile(tmp, text)
  await fs.promises.rename(tmp, file)
}

export async function writeJsonAtomic (file, data) {
  await writeTextAtomic(file, JSON.stringify(data, null, 1))
}

/**
 * Mark a file sparse on NTFS so writing far into a pre-sized file does not
 * make Windows zero-fill everything before it (1.4 s -> 1 ms for a 4 GB file).
 */
export function makeSparse (file) {
  if (process.platform !== 'win32') return Promise.resolve(false)
  return new Promise((resolve) => {
    import('node:child_process').then(({ execFile }) => {
      execFile('fsutil', ['sparse', 'setflag', path.resolve(file)], { windowsHide: true, timeout: 5000 }, (err) => resolve(!err))
    })
  })
}

/** Free bytes on the volume holding `dir` (null if unknown). */
export async function freeSpace (dir) {
  try {
    const s = await fs.promises.statfs(dir)
    return s.bavail * s.bsize
  } catch {
    return null
  }
}

export function formatBytes (b) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++ }
  return `${b.toFixed(i ? 1 : 0)} ${u[i]}`
}

/** Throw a fatal error when `needed` bytes will not fit in `dir`. */
export async function ensureSpace (dir, needed) {
  if (!(needed > 0)) return
  const free = await freeSpace(dir)
  if (free !== null && free < needed + 32 * 1024 * 1024) {
    throw Object.assign(new Error(`Not enough disk space: needs ${formatBytes(needed)}, ${formatBytes(free)} free`), { fatal: true, diskFull: true })
  }
}
