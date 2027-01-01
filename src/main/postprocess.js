import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'

/** Location of the Microsoft Defender command-line scanner, if present. */
export function defenderPath () {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Windows Defender', 'MpCmdRun.exe')
  ]
  // Newer Defender platform versions live under ProgramData.
  const platform = path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows Defender', 'Platform')
  try {
    const versions = fs.readdirSync(platform).sort().reverse()
    for (const v of versions) candidates.unshift(path.join(platform, v, 'MpCmdRun.exe'))
  } catch { /* not there */ }
  return candidates.find((p) => fs.existsSync(p)) || null
}

/**
 * Scan a finished file or folder with Microsoft Defender.
 * Resolves { result: 'clean' | 'threat' | 'unavailable' | 'failed', detail }.
 * Defender quarantines threats on its own; we only report the outcome.
 */
export function scanWithDefender (target) {
  const exe = defenderPath()
  if (!exe) return Promise.resolve({ result: 'unavailable', detail: 'Microsoft Defender was not found' })
  return new Promise((resolve) => {
    execFile(exe, ['-Scan', '-ScanType', '3', '-File', target], { windowsHide: true, timeout: 10 * 60 * 1000 }, (err, stdout) => {
      const out = String(stdout || '')
      if (!err) return resolve({ result: 'clean', detail: 'No threats found' })
      // MpCmdRun exits with 2 when it finds something.
      if (err.code === 2 || /found \d+ threats?/i.test(out)) {
        const name = /Threat\s*:\s*(.+)/i.exec(out)?.[1]?.trim()
        return resolve({ result: 'threat', detail: name ? `Threat found: ${name}` : 'Threat found' })
      }
      resolve({ result: 'failed', detail: out.trim().split(/\r?\n/).pop() || err.message })
    })
  })
}

// ---------------- archive extraction ----------------

const ARCHIVE = /\.(zip|7z|rar|tar|tgz|tbz2?|txz|tar\.(gz|bz2|xz|zst|lz4))$/i
const LATER_PART = /\.part0*([2-9]|\d{2,})\.rar$/i

/** True for archives Windows' built-in tar.exe (libarchive) can unpack. */
export function isArchive (file) {
  const name = path.basename(file || '')
  return ARCHIVE.test(name) && !LATER_PART.test(name)
}

/** The tar.exe that ships with Windows (bsdtar), not a GNU tar from Git or MSYS. */
export function systemTar () {
  const p = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
  return fs.existsSync(p) ? p : null
}

function archiveStem (file) {
  return path.basename(file).replace(/\.part0*1\.rar$/i, '').replace(ARCHIVE, '') || 'extracted'
}

function freeName (dir, name) {
  let candidate = path.join(dir, name)
  for (let n = 2; fs.existsSync(candidate); n++) candidate = path.join(dir, `${name} (${n})`)
  return candidate
}

const GB = 1024 ** 3
const MAX_FILES = 200000

/**
 * How much an archive may unpack to before it is treated as a "zip bomb": 200 times its own size
 * (at least 4 GB), and never so much that less than 1 GB would stay free on the drive.
 */
export async function extractLimits (file) {
  const { size } = await fs.promises.stat(file)
  let maxBytes = Math.max(4 * GB, size * 200)
  try {
    const s = await fs.promises.statfs(path.dirname(file))
    maxBytes = Math.min(maxBytes, Math.max(0, s.bavail * s.bsize - GB))
  } catch { /* free space unknown */ }
  return { maxBytes, maxFiles: MAX_FILES }
}

/** True when the folder holds more than the limits allow. Links are not followed. */
async function overLimit (dir, { maxBytes, maxFiles }) {
  let bytes = 0
  let files = 0
  const stack = [dir]
  while (stack.length) {
    const cur = stack.pop()
    let entries
    try { entries = await fs.promises.readdir(cur, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      const p = path.join(cur, e.name)
      if (e.isDirectory()) stack.push(p)
      else if (e.isFile()) {
        try { bytes += (await fs.promises.stat(p)).size } catch { /* still being written */ }
      }
      if (++files > maxFiles || bytes > maxBytes) return true
    }
  }
  return false
}

/**
 * Unpack an archive into a new folder beside it. If everything inside sits in one
 * top-level folder, that folder is used directly instead of nesting it.
 * Resolves { dir } or rejects with a readable message.
 */
export async function extractArchive (file, { tar = systemTar(), deleteArchive = false, limits = null } = {}) {
  if (!tar) throw new Error('Windows tar.exe was not found')
  const parent = path.dirname(file)
  const dest = freeName(parent, archiveStem(file))
  await fs.promises.mkdir(dest, { recursive: true })
  const max = limits || await extractLimits(file)
  const tooBig = () => new Error('The archive unpacks to far more than expected (possible zip bomb), so it was not extracted')
  let bomb = false
  let timer = null
  try {
    await new Promise((resolve, reject) => {
      // bsdtar refuses absolute paths and ".." entries by default.
      const child = execFile(tar, ['-xf', file, '-C', dest], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, _out, errOut) => {
        clearTimeout(timer)
        if (bomb) return reject(tooBig())
        if (!err) return resolve()
        const msg = String(errOut || err.message).trim().split(/\r?\n/).filter(Boolean).pop() || 'extraction failed'
        if (/passphrase|encrypt|password/i.test(msg)) reject(new Error('The archive is password-protected'))
        else if (/unrecognized archive format|not an archive|unsupported/i.test(msg)) reject(new Error('This archive format is not supported by Windows'))
        else reject(new Error(msg.replace(/^tar(\.exe)?:\s*/i, '')))
      })
      // Watch the output while it grows; the next look waits for this one to finish.
      const watch = async () => {
        if (await overLimit(dest, max)) { bomb = true; child.kill() }
        else if (child.exitCode === null) timer = setTimeout(watch, 1000)
      }
      timer = setTimeout(watch, 500)
    })
    // Small bombs can finish before the first look.
    if (await overLimit(dest, max)) throw tooBig()
  } catch (err) {
    clearTimeout(timer)
    await fs.promises.rm(dest, { recursive: true, force: true }).catch(() => {})
    throw err
  }
  let result = dest
  const entries = await fs.promises.readdir(dest, { withFileTypes: true })
  if (entries.length === 1 && entries[0].isDirectory()) {
    const inner = freeName(parent, entries[0].name)
    await fs.promises.rename(path.join(dest, entries[0].name), inner)
    await fs.promises.rmdir(dest)
    result = inner
  }
  if (deleteArchive) await fs.promises.rm(file, { force: true })
  return { dir: result }
}
