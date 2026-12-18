import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 256 })
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 256 })

export const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'

export class HttpError extends Error {
  constructor (status, message) {
    super(message || `HTTP ${status}`)
    this.status = status
    // 408/425/429 and 5xx are worth retrying; other 4xx mean the link is bad.
    this.fatal = status >= 400 && status < 500 && ![408, 425, 429].includes(status)
  }
}

function parseProxy (proxy) {
  if (!proxy) return null
  try {
    const u = new URL(/^\w+:\/\//.test(proxy) ? proxy : 'http://' + proxy)
    return {
      host: u.hostname,
      port: Number(u.port) || 8080,
      auth: u.username ? 'Basic ' + Buffer.from(decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password)).toString('base64') : null
    }
  } catch {
    return null
  }
}

function connectTunnel (proxy, host, port, timeout) {
  return new Promise((resolve, reject) => {
    const headers = { Host: `${host}:${port}` }
    if (proxy.auth) headers['Proxy-Authorization'] = proxy.auth
    const req = http.request({ host: proxy.host, port: proxy.port, method: 'CONNECT', path: `${host}:${port}`, headers })
    req.setTimeout(timeout, () => req.destroy(new Error('Proxy connect timeout')))
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        reject(new Error(`Proxy CONNECT failed: ${res.statusCode}`))
      } else resolve(socket)
    })
    req.on('error', reject)
    req.end()
  })
}

/**
 * Perform one HTTP(S) request and follow redirects.
 * Resolves with { res, url, req } once headers arrive; the body is left unread.
 */
export async function httpRequest (url, opts = {}) {
  const {
    method = 'GET',
    headers = {},
    timeout = 30000,
    proxy = null,
    maxRedirects = 10,
    insecure = false,
    onRequest = null
  } = opts

  let current = url
  let origin = null
  let sendCredentials = true
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const u = new URL(current)
    // A redirect to another site (or from https to http) must not receive the caller's cookies or login.
    if (origin === null) origin = u
    else if (u.hostname !== origin.hostname || (origin.protocol === 'https:' && u.protocol !== 'https:')) sendCredentials = false
    const isHttps = u.protocol === 'https:'
    if (!isHttps && u.protocol !== 'http:') throw new Error(`Unsupported protocol ${u.protocol}`)
    const port = Number(u.port) || (isHttps ? 443 : 80)
    const px = parseProxy(proxy)

    const reqHeaders = {
      'User-Agent': DEFAULT_UA,
      Accept: '*/*',
      'Accept-Encoding': 'identity',
      ...headers
    }
    if (!sendCredentials) {
      for (const k of Object.keys(reqHeaders)) if (/^(cookie|authorization|proxy-authorization)$/i.test(k)) delete reqHeaders[k]
    }
    if (u.username && sendCredentials) {
      reqHeaders.Authorization = 'Basic ' + Buffer.from(decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password)).toString('base64')
    }

    const options = {
      method,
      headers: reqHeaders,
      host: u.hostname,
      port,
      path: u.pathname + u.search,
      rejectUnauthorized: !insecure,
      servername: u.hostname
    }

    if (px && !isHttps) {
      // Plain HTTP through a proxy: absolute-form request.
      options.host = px.host
      options.port = px.port
      options.path = u.href.replace(/#.*$/, '')
      options.agent = httpAgent
      reqHeaders.Host = u.host
      if (px.auth) reqHeaders['Proxy-Authorization'] = px.auth
    } else if (px && isHttps) {
      const socket = await connectTunnel(px, u.hostname, port, timeout)
      options.agent = false
      options.createConnection = () => tls.connect({ socket, servername: u.hostname, rejectUnauthorized: !insecure })
    } else {
      options.agent = isHttps ? httpsAgent : httpAgent
    }

    const { req, res } = await new Promise((resolve, reject) => {
      const req = (isHttps ? https : http).request(options, (res) => resolve({ req, res }))
      req.setTimeout(timeout, () => req.destroy(new Error('Connection timed out')))
      req.on('error', reject)
      if (onRequest) onRequest(req)
      req.end()
    })

    if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
      res.resume()
      current = new URL(res.headers.location, current).href
      continue
    }
    return { req, res, url: current }
  }
  throw new Error('Too many redirects')
}
