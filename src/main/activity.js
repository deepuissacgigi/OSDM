import fs from 'node:fs'
import { writeJsonAtomic } from './engine/util.js'

const KEEP = 500

/** A readable name for a download whose file name is not known yet. */
function nameFromUrl (url) {
  try {
    const u = new URL(url)
    if (u.protocol === 'magnet:') return u.searchParams.get('dn') || url
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '')
    return last || u.hostname
  } catch { return url }
}

/**
 * A short history of what happened to downloads (added, finished, failed,
 * retried, scanned, extracted), shown in the Activity panel.
 */
export class ActivityLog {
  constructor (file) {
    this.file = file
    this.entries = []
    this.timer = null
    this.listeners = new Set()
  }

  load () {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (Array.isArray(d)) this.entries = d.slice(-KEEP)
    } catch { /* first run */ }
  }

  /** kind: added | done | failed | retry | scan | threat | extracted | extract-failed | info */
  add (kind, item, text) {
    const e = { t: Date.now(), kind, id: item?.id || null, name: item?.filename || nameFromUrl(item?.url || item?.magnet || ''), text: text || '' }
    this.entries.push(e)
    if (this.entries.length > KEEP) this.entries.splice(0, this.entries.length - KEEP)
    for (const fn of this.listeners) fn(e)
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.save().catch(() => {}), 2000)
    return e
  }

  list () { return this.entries.slice() }

  clear () {
    this.entries = []
    return this.save()
  }

  onEntry (fn) { this.listeners.add(fn) }

  async save () {
    clearTimeout(this.timer)
    await writeJsonAtomic(this.file, this.entries)
  }
}
