import { httpRequest } from './engine/http-client.js'

const decode = (s) => String(s || '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&amp;/g, '&')
  .trim()

const tag = (block, name) => {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(block)
  return m ? decode(m[1]) : ''
}

/** Read the items of an RSS or Atom feed. Each has a title, a download link (magnet / .torrent / page) and a stable id. */
export function parseFeed (xml) {
  const items = []
  const re = /<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi
  let m
  while ((m = re.exec(String(xml || '')))) {
    const block = m[2]
    const title = tag(block, 'title')
    const magnet = (/magnet:\?[^"'<>\s]+/i.exec(decode(block)) || [])[0] || ''
    const enclosure = (/<enclosure[^>]*\surl=["']([^"']+)["']/i.exec(block) || [])[1] || ''
    const atomLink = (/<link[^>]*\shref=["']([^"']+)["']/i.exec(block) || [])[1] || ''
    const link = magnet || decode(enclosure) || decode(atomLink) || tag(block, 'link')
    const id = tag(block, 'guid') || tag(block, 'id') || link || title
    if (title && link) items.push({ id, title, link, published: tag(block, 'pubDate') || tag(block, 'updated') })
  }
  return items
}

/** include / exclude are lists of words or /regex/ patterns separated by new lines or "|"-free commas. */
function compile (text) {
  return String(text || '').split(/\r?\n|,/).map((t) => t.trim()).filter(Boolean).map((t) => {
    const r = /^\/(.+)\/([a-z]*)$/.exec(t)
    if (r) { try { return new RegExp(r[1], r[2] || 'i') } catch { /* fall through to plain text */ } }
    return new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'), 'i')
  })
}

export function matchesFilters (title, include, exclude) {
  const inc = compile(include)
  const exc = compile(exclude)
  if (exc.some((r) => r.test(title))) return false
  return inc.length === 0 || inc.some((r) => r.test(title))
}

/** Checks the user's feeds on a timer and adds new matching items. Feeds live in settings.rssFeeds. */
export class RssWatcher {
  constructor ({ manager, log, onAdded }) {
    this.manager = manager
    this.log = log || (() => {})
    this.onAdded = onAdded || (() => {})
    this.timer = null
    this.running = false
  }

  start () {
    this.stop()
    this.timer = setInterval(() => this.check().catch(() => {}), 60 * 1000)
    setTimeout(() => this.check().catch(() => {}), 15000)
  }

  stop () { if (this.timer) clearInterval(this.timer); this.timer = null }

  async fetchFeed (url) {
    const s = this.manager.settings
    const { res } = await httpRequest(url, { timeout: 20000, proxy: s.proxyEnabled ? s.proxy : null })
    if (res.statusCode >= 400) { res.resume(); throw new Error('HTTP ' + res.statusCode) }
    let body = ''
    for await (const c of res) { body += c; if (body.length > 5 * 1024 * 1024) break }
    return parseFeed(body)
  }

  /** Check every feed that is due (or one feed right now, when `only` is its id). Returns a short report. */
  async check (only = null) {
    if (this.running) return []
    this.running = true
    const report = []
    try {
      const feeds = [...(this.manager.settings.rssFeeds || [])]
      let changed = false
      for (const feed of feeds) {
        if (!feed.url || (!only && feed.enabled === false)) continue
        if (only && feed.id !== only) continue
        const every = Math.max(5, Number(this.manager.settings.rssIntervalMin) || 30) * 60000
        if (!only && Date.now() - (feed.checkedAt || 0) < every) continue
        feed.checkedAt = Date.now()
        changed = true
        try {
          const items = await this.fetchFeed(feed.url)
          const seen = new Set(feed.seen || [])
          const first = !feed.seen // the first look only records what is already there, unless asked to grab it
          let added = 0
          for (const it of items) {
            if (seen.has(it.id)) continue
            seen.add(it.id)
            if (first && !feed.grabExisting) continue
            if (!matchesFilters(it.title, feed.include, feed.exclude)) continue
            const r = this.manager.add({ urls: it.link, dir: feed.dir || undefined, start: feed.paused ? 'paused' : 'queue', autoSelectFiles: true })
            if (r.added.length) { added++; this.onAdded(feed, it) }
          }
          feed.seen = [...seen].slice(-1000)
          feed.error = ''
          feed.lastAdded = added
          report.push({ id: feed.id, items: items.length, added })
        } catch (err) {
          feed.error = err.message
          report.push({ id: feed.id, error: err.message })
        }
      }
      if (changed) await this.manager.updateSettings({ rssFeeds: feeds })
    } finally {
      this.running = false
    }
    return report
  }
}
