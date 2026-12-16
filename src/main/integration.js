import http from 'node:http'

const EXT_ORIGIN = /^(chrome-extension|moz-extension|extension|safari-web-extension):\/\//i

/**
 * Local HTTP endpoint used by the OSDM browser extension.
 *
 * Bound to 127.0.0.1 only. Requests that change anything must come from a
 * browser-extension origin, and the Host header must be the loopback address,
 * which stops ordinary web pages (and DNS rebinding) from adding downloads.
 */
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

export class IntegrationServer {
  constructor ({ port, version, onAdd, log }) {
    this.port = port
    this.version = version
    this.onAdd = onAdd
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
      headers['Access-Control-Allow-Headers'] = 'Content-Type, X-OSDM'
      headers.Vary = 'Origin'
    }
    res.writeHead(status, headers)
    res.end(JSON.stringify(body))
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

    if (req.method === 'GET' && url.pathname === '/ping') {
      return this.send(res, 200, { app: 'OSDM', version: this.version }, origin)
    }

    if (req.method === 'POST' && url.pathname === '/add') {
      if (!EXT_ORIGIN.test(origin) || req.headers['x-osdm'] !== '1') return this.send(res, 403, { error: 'forbidden' })
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 8 * 1024 * 1024) return this.send(res, 413, { error: 'too large' }, origin)
      }
      let data
      try { data = JSON.parse(body) } catch { return this.send(res, 400, { error: 'bad json' }, origin) }
      const urls = (Array.isArray(data.urls) ? data.urls : [data.url]).filter((u) => typeof u === 'string' && /^(https?:|ftps?:|magnet:)/i.test(u))
      if (!urls.length) return this.send(res, 400, { error: 'no urls' }, origin)
      try {
        const result = await this.onAdd({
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
          source: 'browser'
        })
        return this.send(res, 200, { ok: true, ...result }, origin)
      } catch (err) {
        return this.send(res, 500, { error: err.message }, origin)
      }
    }
    this.send(res, 404, { error: 'not found' }, origin)
  }
}
