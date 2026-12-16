import fs from 'node:fs'
import { writeJsonAtomic } from './engine/util.js'

const DAY_KEEP = 400

export function dayKey (t = Date.now()) {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const empty = () => ({ version: 1, since: Date.now(), totalBytes: 0, totalUp: 0, totalFiles: 0, activeSeconds: 0, peakSpeed: 0, days: {}, hosts: {}, types: {} })

/**
 * Download history totals. They outlive the download list: removing a finished
 * download does not take it out of the statistics.
 */
export class Stats {
  constructor (file) {
    this.file = file
    this.data = empty()
    this.dirty = false
  }

  load () {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (d && d.version === 1) this.data = { ...empty(), ...d }
    } catch { /* first run */ }
  }

  async save () {
    if (!this.dirty) return
    this.dirty = false
    this.prune()
    await writeJsonAtomic(this.file, this.data)
  }

  reset () {
    this.data = empty()
    this.dirty = true
  }

  day (t) {
    const k = dayKey(t)
    return (this.data.days[k] ||= { bytes: 0, up: 0, files: 0 })
  }

  addBytes (n, t = Date.now()) {
    if (!(n > 0)) return
    this.day(t).bytes += n
    this.data.totalBytes += n
    this.dirty = true
  }

  addUpload (n, t = Date.now()) {
    if (!(n > 0)) return
    this.day(t).up += n
    this.data.totalUp += n
    this.dirty = true
  }

  /** Called twice a second with the current total speed. */
  sample (speed, seconds) {
    if (speed > 0) this.data.activeSeconds += seconds
    if (speed > this.data.peakSpeed) this.data.peakSpeed = speed
  }

  fileDone (item, t = Date.now()) {
    const size = Math.max(0, item.size > 0 ? item.size : item.downloaded || 0)
    let host = 'Other'
    if (item.type === 'torrent') host = 'BitTorrent'
    else {
      try { host = new URL(item.url).hostname.replace(/^www\./, '') } catch { /* keep */ }
    }
    const h = (this.data.hosts[host] ||= { bytes: 0, files: 0 })
    h.bytes += size
    h.files++
    const c = (this.data.types[item.category || 'Other'] ||= { bytes: 0, files: 0 })
    c.bytes += size
    c.files++
    this.day(t).files++
    this.data.totalFiles++
    this.dirty = true
  }

  prune () {
    const keys = Object.keys(this.data.days).sort()
    for (const k of keys.slice(0, Math.max(0, keys.length - DAY_KEEP))) delete this.data.days[k]
    // Keep the host table small: fold the long tail into "Other sites".
    const hosts = Object.entries(this.data.hosts).sort((a, b) => b[1].bytes - a[1].bytes)
    if (hosts.length > 200) {
      const other = (this.data.hosts['Other sites'] ||= { bytes: 0, files: 0 })
      for (const [k, v] of hosts.slice(200)) {
        if (k === 'Other sites') continue
        other.bytes += v.bytes
        other.files += v.files
        delete this.data.hosts[k]
      }
    }
  }

  summary (now = Date.now()) {
    const d = this.data
    const days = []
    for (let i = 29; i >= 0; i--) {
      const t = now - i * 86400000
      const k = dayKey(t)
      days.push({ date: k, bytes: d.days[k]?.bytes || 0, up: d.days[k]?.up || 0, files: d.days[k]?.files || 0 })
    }
    const sumSince = (fromKey) => Object.entries(d.days).filter(([k]) => k >= fromKey).reduce((a, [, v]) => a + v.bytes, 0)
    const today = new Date(now)
    const monthKey = dayKey(new Date(today.getFullYear(), today.getMonth(), 1).getTime())
    const top = (obj, n) => Object.entries(obj).map(([name, v]) => ({ name, ...v })).sort((a, b) => b.bytes - a.bytes || b.files - a.files).slice(0, n)
    return {
      since: d.since,
      totalBytes: d.totalBytes,
      totalUp: d.totalUp,
      totalFiles: d.totalFiles,
      todayBytes: d.days[dayKey(now)]?.bytes || 0,
      weekBytes: sumSince(dayKey(now - 6 * 86400000)),
      monthBytes: sumSince(monthKey),
      avgSpeed: d.activeSeconds > 0 ? d.totalBytes / d.activeSeconds : 0,
      peakSpeed: d.peakSpeed,
      days,
      hosts: top(d.hosts, 8),
      types: top(d.types, 10)
    }
  }
}
