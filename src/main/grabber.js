import path from 'node:path'
import { CATEGORIES, filenameFromUrl } from './engine/util.js'
import { httpRequest } from './engine/http-client.js'

const PAGE_EXT = new Set(['', 'html', 'htm', 'php', 'asp', 'aspx', 'jsp', 'cgi', 'shtml', 'xhtml'])

/** Sort picked links into types, with a display name and host. */
export function classifyLinks (links) {
  const seen = new Set()
  const out = []
  for (const l of links || []) {
    const url = typeof l === 'string' ? l : l?.url
    if (!url || seen.has(url)) continue
    seen.add(url)
    const text = (typeof l === 'object' && l.text) || ''
    if (/^magnet:/i.test(url)) {
      const dn = /[?&]dn=([^&]+)/i.exec(url)
      out.push({ url, text, name: dn ? decodeURIComponent(dn[1].replace(/\+/g, ' ')) : text || 'Magnet link', ext: '', category: 'Torrents', host: '' })
      continue
    }
    let u
    try { u = new URL(url) } catch { continue }
    if (!/^(https?|ftps?):$/.test(u.protocol)) continue
    const file = filenameFromUrl(url) || ''
    const ext = path.extname(decodeURIComponent(u.pathname)).slice(1).toLowerCase()
    let category = 'Other'
    if (ext === 'torrent') category = 'Torrents'
    else if (PAGE_EXT.has(ext)) category = 'Pages'
    else {
      for (const [cat, exts] of Object.entries(CATEGORIES)) if (exts.includes(ext)) { category = cat; break }
    }
    const name = category === 'Pages' ? (text || u.hostname + u.pathname) : (file || text || url)
    out.push({ url, text, name, ext, category, host: u.hostname })
  }
  return out
}

const decodeEntities = (s) => s
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))

/** Pull link targets out of an HTML page (anchors, media sources, images). */
export function extractLinks (html, baseUrl) {
  const base = /<base\s[^>]*href\s*=\s*["']([^"']+)["']/i.exec(html)
  let root = baseUrl
  try { if (base) root = new URL(decodeEntities(base[1]), baseUrl).href } catch { /* keep page url */ }
  const out = []
  const re = /<(a|area|video|audio|source|embed|img)\b([^>]*)>/gi
  let m
  while ((m = re.exec(html))) {
    const tag = m[1].toLowerCase()
    const attrs = m[2]
    const attr = tag === 'a' || tag === 'area' ? 'href' : 'src'
    const v = new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs)
    if (!v) continue
    const raw = decodeEntities(v[1] ?? v[2] ?? v[3] ?? '').trim()
    if (!raw || /^(javascript|mailto|tel|data|#)/i.test(raw)) continue
    let url
    try { url = new URL(raw, root).href.split('#')[0] } catch { continue }
    let text = ''
    if (tag === 'a') {
      const end = html.slice(re.lastIndex, re.lastIndex + 800).search(/<\/a>|<a\b/i)
      const inner = end >= 0 ? html.slice(re.lastIndex, re.lastIndex + end) : ''
      text = decodeEntities(inner.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 200)
    }
    else if (tag === 'img') text = (/\balt\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1] || '').trim()
    out.push({ url, text })
  }
  return out
}

/** Download a web page and list the links on it. */
export async function fetchPageLinks (url, { proxy = null, userAgent = null } = {}) {
  const { res, url: finalUrl } = await httpRequest(url, {
    headers: userAgent ? { 'User-Agent': userAgent } : {},
    proxy,
    timeout: 20000
  })
  if (res.statusCode >= 400) { res.resume(); throw new Error(`The page responded ${res.statusCode}`) }
  const type = String(res.headers['content-type'] || '')
  if (type && !/html|xml|text\/plain/i.test(type)) { res.resume(); throw new Error('That address is a file, not a web page. Use Add URL to download it.') }
  let html = ''
  res.setEncoding('utf8')
  for await (const chunk of res) {
    html += chunk
    if (html.length > 8 * 1024 * 1024) { res.destroy(); break }
  }
  const title = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]
  return { title: title ? decodeEntities(title).trim() : null, url: finalUrl || url, links: classifyLinks(extractLinks(html, finalUrl || url)) }
}

/** Cookie header for one host from a browser cookie list. */
export function cookieHeaderFor (jar, url) {
  if (!jar?.length) return null
  let host
  try { host = new URL(url).hostname } catch { return null }
  const parts = jar.filter((c) => {
    const d = c.domain.replace(/^\./, '')
    return host === d || (!c.hostOnly && host.endsWith('.' + d))
  }).map((c) => `${c.name}=${c.value}`)
  return parts.length ? parts.join('; ') : null
}
