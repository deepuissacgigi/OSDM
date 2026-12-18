import http from 'node:http'
import crypto from 'node:crypto'

const EXT_ORIGIN = /^(chrome-extension|moz-extension|extension|safari-web-extension):\/\//i
const START_MODES = new Set(['now', 'queue', 'paused'])

/** Keep only well-formed cookie records from the extension. */
export function cleanCookieJar (jar) {
  if (!Array.isArray(jar)) return null
  const out = []
  for (const c of jar.slice(0, 1000)) {
    if (!c || typeof c.name !== 'string' || typeof c.value !== 'string' || typeof c.domain !== 'string') continue
    if (/[\t\r\n]/.test(c.name + c.value + c.domain + (c.path || ''))) continue
    out.push({ domain: c.domain, path: typeof c.path === 'string' ? c.path : '/', secure: !!c.secure, name: c.name, value: c.value, expires: Number(c.expires) || 0, hostOnly: !!c.hostOnly })
  }
  return out.length ? out : null
}

/** Compare two secrets without leaking where they differ. */
export function sameSecret (a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
  const x = crypto.createHash('sha256').update(a).digest()
  const y = crypto.createHash('sha256').update(b).digest()
  return crypto.timingSafeEqual(x, y)
}

/** Turn the JSON the extension sends into the options the app understands (unknown fields are dropped). */
export function cleanAddRequest (data) {
  const urls = (Array.isArray(data.urls) ? data.urls : [data.url]).filter((u) => typeof u === 'string' && /^(https?:|ftps?:|magnet:)/i.test(u))
  const req = {
    urls,
    referer: typeof data.referer === 'string' ? data.referer : null,
    cookies: typeof data.cookies === 'string' ? data.cookies : null,
    userAgent: typeof data.userAgent === 'string' ? data.userAgent : null,
    filename: typeof data.filename === 'string' ? data.filename : null,
    fileSize: Number(data.fileSize) || 0,
    media: data.media === true,
    title: typeof data.title === 'string' ? data.title : null,
    cookieJar: cleanCookieJar(data.cookieJar),
    grab: data.grab === true,
    links: Array.isArray(data.links) ? data.links.slice(0, 5000).filter((l) => l && typeof l.url === 'string').map((l) => ({ url: l.url, text: typeof l.text === 'string' ? l.text.slice(0, 200) : '' })) : null,
    // "Send to" choices from the extension popup.
    category: typeof data.category === 'string' ? data.category.slice(0, 30) : null,
    start: START_MODES.has(data.start) ? data.start : null,
    speedLimit: Math.max(0, Number(data.speedLimit) || 0),
    direct: data.direct === true,
    confirm: data.confirm === true,
    source: 'browser'
  }
  if (data.mediaOptions && typeof data.mediaOptions === 'object') {
    const m = data.mediaOptions
    req.media = {
      quality: ['best', '2160', '1080', '720', '480', 'audio'].includes(String(m.quality)) ? String(m.quality) : undefined,
      subtitles: m.subtitles === true,
      playlist: m.playlist === true,
      thumbnail: m.thumbnail === true
    }
  }
  return req
}

/**
 * Local HTTP endpoint used by the OSDM browser extension.
 *
 * Bound to 127.0.0.1 only. Requests must come from a browser-extension origin and carry the
 * pairing token the user approved in the app. The Host header must be the loopback address,
 * which stops ordinary web pages (and DNS rebinding) from reaching it.
 */
export class IntegrationServer {
  constructor ({ port, version, onAdd, onPair, onList, onAction, onOptions, onFormats, getToken, requireToken, log }) {
    this.port = port
    this.version = version
    this.onAdd = onAdd
    this.onPair = onPair
    this.onList = onList
    this.onAction = onAction
    this.onOptions = onOptions
    this.onFormats = onFormats
    this.getToken = getToken || (() => '')
    this.requireToken = requireToken || (() => true)
    this.log = log
    this.server = null
  }

  start () {
    return new Promise((resolve) => {
      this.server = http.createServer((req, res) => this.handle(req, res))
      this.server.on('error', (err) => {
        this.log?.(`integration server: ${err.message}`)
        resolve(false)
      })
      this.server.listen(this.port, '127.0.0.1', () => resolve(true))
    })
  }

  stop () {
    if (this.server) this.server.close()
    this.server = null
  }

  async restart (port) {
    this.stop()
    this.port = port
    return this.start()
  }

  send (res, status, body, origin) {
    const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
    if (origin && EXT_ORIGIN.test(origin)) {
      headers['Access-Control-Allow-Origin'] = origin
      headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS'
      headers['Access-Control-Allow-Headers'] = 'Content-Type, X-OSDM, X-OSDM-Token'
      headers.Vary = 'Origin'
    }
    res.writeHead(status, headers)
    res.end(JSON.stringify(body))
  }

  /**
   * Browsers send an extension Origin on most requests but may leave it out on a plain GET.
   * A web page can never get here: it would carry its own site as Origin and cannot add the X-OSDM header.
   */
  fromExtension (req) {
    const origin = req.headers.origin || ''
    return req.headers['x-osdm'] === '1' && (origin === '' || EXT_ORIGIN.test(origin))
  }

  authorized (req) {
    if (!this.fromExtension(req)) return false
    if (!this.requireToken()) return true
    return sameSecret(String(req.headers['x-osdm-token'] || ''), this.getToken())
  }

  async readJson (req, res, origin, limit = 8 * 1024 * 1024) {
    let body = ''
    for await (const chunk of req) {
      body += chunk
      if (body.length > limit) { this.send(res, 413, { error: 'too large' }, origin); return null }
    }
    try { return JSON.parse(body || '{}') } catch { this.send(res, 400, { error: 'bad json' }, origin); return null }
  }

  async handle (req, res) {
    const origin = req.headers.origin || ''
    const host = String(req.headers.host || '')
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) return this.send(res, 403, { error: 'bad host' })

    if (req.method === 'OPTIONS') {
      if (!EXT_ORIGIN.test(origin)) return this.send(res, 403, { error: 'forbidden' })
      return this.send(res, 204, {}, origin)
    }
    const url = new URL(req.url, 'http://127.0.0.1')

    // Anyone on this computer may ask whether the app is running; only a paired extension learns more.
    if (req.method === 'GET' && url.pathname === '/ping') {
      return this.send(res, 200, { app: 'OSDM', version: this.version, paired: this.authorized(req), pairing: this.requireToken() }, origin)
    }

    // The user approves each new browser in a dialog inside the app.
    if (req.method === 'POST' && url.pathname === '/pair') {
      if (!this.fromExtension(req)) return this.send(res, 403, { error: 'forbidden' })
      const token = await this.onPair?.(origin || 'a program on this computer')
      if (!token) return this.send(res, 403, { error: 'declined' }, origin)
      return this.send(res, 200, { token }, origin)
    }

    if (!this.authorized(req)) {
      return this.send(res, this.fromExtension(req) ? 401 : 403, { error: this.fromExtension(req) ? 'pair' : 'forbidden' }, origin)
    }

    try {
      if (req.method === 'GET' && url.pathname === '/downloads') return this.send(res, 200, await this.onList(), origin)
      if (req.method === 'GET' && url.pathname === '/options') return this.send(res, 200, await this.onOptions(), origin)

      if (req.method === 'POST' && url.pathname === '/action') {
        const data = await this.readJson(req, res, origin, 4096)
        if (!data) return
        const ok = await this.onAction(String(data.action || ''), typeof data.id === 'string' ? data.id : null)
        return this.send(res, ok ? 200 : 400, { ok: !!ok }, origin)
      }

      if (req.method === 'POST' && url.pathname === '/formats') {
        const data = await this.readJson(req, res, origin, 8192)
        if (!data) return
        if (typeof data.url !== 'string' || !/^https?:\/\//i.test(data.url)) return this.send(res, 400, { error: 'bad url' }, origin)
        try { return this.send(res, 200, await this.onFormats(data.url), origin) } catch (err) { return this.send(res, 502, { error: err.message }, origin) }
      }

      if (req.method === 'POST' && url.pathname === '/add') {
        const data = await this.readJson(req, res, origin)
        if (!data) return
        const req2 = cleanAddRequest(data)
        if (!req2.urls.length) return this.send(res, 400, { error: 'no urls' }, origin)
        const result = await this.onAdd(req2)
        return this.send(res, 200, { ok: true, ...result }, origin)
      }
    } catch (err) {
      return this.send(res, 500, { error: err.message }, origin)
    }
    this.send(res, 404, { error: 'not found' }, origin)
  }
}
