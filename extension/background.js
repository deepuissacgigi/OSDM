// Open Source Download Manager browser extension (Chrome, Edge, Firefox).
// Hands downloads, videos and links over to the desktop app.
const DEFAULTS = { enabled: true, port: 17788, minSizeKB: 0, skipExt: '', videoButton: true }

async function getOptions () {
  return { ...DEFAULTS, ...(await chrome.storage.local.get(Object.keys(DEFAULTS))) }
}

async function endpoint (path) {
  const { port } = await getOptions()
  return `http://127.0.0.1:${port}${path}`
}

async function ping () {
  try {
    const r = await fetch(await endpoint('/ping'), { signal: AbortSignal.timeout(1500) })
    return r.ok ? await r.json() : null
  } catch {
    return null
  }
}

async function cookieList (urls) {
  const seen = new Map()
  for (const url of urls) {
    if (!url || !/^https?:/i.test(url)) continue
    try {
      for (const c of await chrome.cookies.getAll({ url })) seen.set(`${c.domain}|${c.path}|${c.name}`, c)
    } catch { /* no access */ }
  }
  return [...seen.values()]
}

function cookieMatches (c, host) {
  const d = c.domain.replace(/^\./, '')
  return host === d || (!c.hostOnly && host.endsWith('.' + d))
}

async function sendToApp (payload) {
  const first = payload.urls?.[0]
  const jar = await cookieList([first, payload.referer])
  if (first && /^https?:/i.test(first) && !payload.cookies && !payload.grab) {
    const host = new URL(first).hostname
    payload.cookies = jar.filter((c) => cookieMatches(c, host)).map((c) => `${c.name}=${c.value}`).join('; ')
  }
  // Videos and picked links get the full cookie list (domain, path, expiry), so sign-ins keep working.
  if (payload.media || payload.grab) {
    payload.cookieJar = jar.map((c) => ({
      domain: c.domain, path: c.path, secure: !!c.secure, name: c.name, value: c.value,
      expires: Math.floor(c.expirationDate || 0), hostOnly: !!c.hostOnly
    }))
  }
  payload.userAgent = navigator.userAgent
  const r = await fetch(await endpoint('/add'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-OSDM': '1' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000)
  })
  if (!r.ok) throw new Error(`the app responded ${r.status}`)
  return r.json()
}

function notifyError (message) {
  chrome.notifications.create({ type: 'basic', iconUrl: 'icons/icon48.png', title: 'Open Source Download Manager', message })
}

// ---------- download interception ----------

const handled = new Set()
const bypass = new Set() // URLs handed back to the browser after the app refused them

chrome.downloads.onCreated.addListener(async (item) => {
  const opts = await getOptions()
  if (!opts.enabled) return
  const url = item.finalUrl || item.url
  if (!/^https?:/i.test(url) || handled.has(item.id)) return
  if (bypass.delete(url)) return
  if (opts.minSizeKB > 0 && item.fileSize > 0 && item.fileSize < opts.minSizeKB * 1024) return
  const ext = (item.filename || url).split(/[?#]/)[0].split('.').pop().toLowerCase()
  const skip = opts.skipExt.split(/[\s,]+/).map((x) => x.replace(/^\./, '').toLowerCase()).filter(Boolean)
  if (skip.includes(ext)) return

  const app = await ping()
  if (!app) return // App not running: let the browser download normally.
  handled.add(item.id)
  try {
    await chrome.downloads.cancel(item.id)
    await chrome.downloads.erase({ id: item.id })
  } catch { /* already finished */ }
  try {
    await sendToApp({
      urls: [url],
      referer: item.referrer || null,
      filename: item.filename ? item.filename.split(/[\\/]/).pop() : null,
      fileSize: item.fileSize || item.totalBytes || 0,
      mime: item.mime || null
    })
  } catch (err) {
    notifyError('Could not hand the download over: ' + err.message)
    bypass.add(url)
    chrome.downloads.download({ url }) // fall back to the browser
  }
})

// ---------- video and stream detection ----------

const MEDIA_SITES = /(^|\.)(youtube\.com|youtu\.be|vimeo\.com|dailymotion\.com|twitch\.tv|x\.com|twitter\.com|tiktok\.com|instagram\.com|facebook\.com|soundcloud\.com|reddit\.com|bilibili\.com|bandcamp\.com|rumble\.com|odysee\.com|streamable\.com|kick\.com)$/i
const STREAM_EXT = /\.(m3u8|mpd)(\?|#|$)/i
const FILE_EXT = /\.(mp4|m4v|webm|mkv|mov|avi|flv|mp3|m4a|aac|ogg|oga|opus|flac|wav)(\?|#|$)/i
const SEGMENT = /\.(ts|m4s|vtt|webvtt)(\?|#|$)|[?&](range|bytes)=|\/seg(ment)?[-_]?\d+|\/frag(ment)?[-_]?\d+|googlevideo\.com|\/videoplayback/i
const MIN_FILE = 512 * 1024

const media = new Map() // tabId -> [{ url, kind, mime, size, at }]
let persistTimer = null

// The background may be unloaded between events: keep the list in session storage.
const restored = (chrome.storage.session ? chrome.storage.session.get('media') : Promise.resolve({})).then((r) => {
  for (const [tab, list] of Object.entries(r?.media || {})) if (!media.has(Number(tab))) media.set(Number(tab), list)
}).catch(() => {})

function persist () {
  clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    chrome.storage.session?.set({ media: Object.fromEntries(media) }).catch(() => {})
  }, 400)
}

function setBadge (tabId) {
  const n = media.get(tabId)?.length || 0
  Promise.resolve(chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' })).catch(() => {})
  Promise.resolve(chrome.action.setBadgeBackgroundColor({ tabId, color: '#2f6bff' })).catch(() => {})
}

function classify (url, headers) {
  const h = Object.fromEntries((headers || []).map((x) => [x.name.toLowerCase(), x.value || '']))
  const type = (h['content-type'] || '').split(';')[0].trim().toLowerCase()
  const size = Number(h['content-length']) || 0
  if (/mpegurl/.test(type) || /\.m3u8(\?|#|$)/i.test(url)) return { kind: 'hls', mime: type, size: 0 }
  if (/dash\+xml/.test(type) || /\.mpd(\?|#|$)/i.test(url)) return { kind: 'dash', mime: type, size: 0 }
  if (SEGMENT.test(url) || type === 'video/mp2t' || type === 'video/iso.segment') return null
  if (/^(video|audio)\//.test(type) || FILE_EXT.test(url)) {
    const range = h['content-range'] && /\/(\d+)/.exec(h['content-range'])
    const total = range ? Number(range[1]) : size
    if (total && total < MIN_FILE) return null
    return { kind: 'file', mime: type, size: total }
  }
  return null
}

chrome.webRequest.onHeadersReceived.addListener((d) => {
  if (d.tabId < 0 || d.statusCode >= 400) return
  if (!STREAM_EXT.test(d.url) && !FILE_EXT.test(d.url) && !['media', 'xmlhttprequest', 'other', 'object'].includes(d.type)) return
  const c = classify(d.url, d.responseHeaders)
  if (!c) return
  const list = media.get(d.tabId) || []
  const key = d.url.split('#')[0]
  if (list.some((m) => m.url === key)) return // players re-request playlists every few seconds
  list.push({ url: key, ...c, at: Date.now() })
  media.set(d.tabId, list.slice(-25))
  setBadge(d.tabId)
  persist()
}, { urls: ['<all_urls>'] }, ['responseHeaders'])

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading' && info.url) {
    media.delete(tabId)
    setBadge(tabId)
    persist()
  }
})
chrome.tabs.onRemoved.addListener((tabId) => { media.delete(tabId); persist() })

function pageIsMediaSite (url) {
  try { return MEDIA_SITES.test(new URL(url).hostname) } catch { return false }
}

function bestStream (list) {
  // HLS/DASH: the master playlist is requested first; variants after it add nothing.
  const streams = list.filter((m) => m.kind === 'hls' || m.kind === 'dash')
  if (streams.length) return streams[0]
  return [...list].sort((a, b) => (b.size || 0) - (a.size || 0))[0] || null
}

function safeName (title, ext) {
  if (!title) return null
  return `${title.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150)}.${ext}`
}

/** Send the video playing in a tab (or frame) to the app. */
async function downloadVideo (tab, { src, frameUrl, pick } = {}) {
  await restored
  const pageUrl = tab.url
  const title = tab.title || null
  const list = media.get(tab.id) || []
  const referer = frameUrl || pageUrl
  // Known video sites: let yt-dlp work from the page address (best quality, proper title).
  if (!pick && pageIsMediaSite(pageUrl)) return sendToApp({ urls: [pageUrl], referer: pageUrl, media: true, title })
  if (!pick && frameUrl && pageIsMediaSite(frameUrl)) return sendToApp({ urls: [frameUrl], referer: pageUrl, media: true, title })
  let chosen = pick
  if (!chosen && src && /^https?:/i.test(src)) chosen = { url: src, kind: STREAM_EXT.test(src) ? 'hls' : 'file' }
  if (!chosen) chosen = bestStream(list)
  if (!chosen) return sendToApp({ urls: [pageUrl], referer: pageUrl, media: true, title }) // let yt-dlp try the page
  if (chosen.kind === 'file') {
    const ext = (FILE_EXT.exec(chosen.url) || [])[1] || (chosen.mime?.startsWith('audio/') ? 'mp3' : 'mp4')
    return sendToApp({ urls: [chosen.url], referer, filename: safeName(title, ext) })
  }
  return sendToApp({ urls: [chosen.url], referer, media: true, title })
}

// ---------- link picking ----------

async function collectLinks (tabId, selectionOnly) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: !selectionOnly },
    args: [selectionOnly],
    func: (onlySelection) => {
      const sel = window.getSelection()
      const inSel = (el) => !onlySelection || (sel && sel.containsNode(el, true))
      const out = []
      for (const a of document.querySelectorAll('a[href]')) {
        if (inSel(a)) out.push({ url: a.href, text: (a.textContent || a.title || '').trim().replace(/\s+/g, ' ').slice(0, 200) })
      }
      for (const m of document.querySelectorAll('video[src], audio[src], video source[src], audio source[src], embed[src]')) {
        if (inSel(m)) out.push({ url: m.src, text: m.title || '' })
      }
      for (const img of document.querySelectorAll('img[src]')) {
        if (inSel(img) && img.naturalWidth >= 200) out.push({ url: img.currentSrc || img.src, text: img.alt || '' })
      }
      return out
    }
  })
  const seen = new Map()
  for (const r of results || []) {
    for (const l of r.result || []) {
      if (!/^(https?:|ftps?:|magnet:)/i.test(l.url)) continue
      const key = l.url.split('#')[0]
      if (!seen.has(key) || (!seen.get(key).text && l.text)) seen.set(key, { ...l, url: key })
    }
  }
  return [...seen.values()].slice(0, 5000)
}

async function pickLinks (tab, selectionOnly) {
  const links = await collectLinks(tab.id, selectionOnly)
  if (!links.length) throw new Error('No links found on this page.')
  await sendToApp({ urls: links.map((l) => l.url), links, grab: true, referer: tab.url, title: tab.title })
  return links.length
}

// ---------- context menus ----------

function createMenus () {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'osdm-link', title: 'Download link with Open Source DM', contexts: ['link'] })
    chrome.contextMenus.create({ id: 'osdm-media', title: 'Download this media with Open Source DM', contexts: ['video', 'audio', 'image'] })
    chrome.contextMenus.create({ id: 'osdm-video', title: 'Download video from this page', contexts: ['page', 'video'] })
    chrome.contextMenus.create({ id: 'osdm-all', title: 'Pick links to download from this page…', contexts: ['page'] })
    chrome.contextMenus.create({ id: 'osdm-selection', title: 'Download selected links…', contexts: ['selection'] })
  })
}
chrome.runtime.onInstalled.addListener(createMenus)

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  try {
    if (!(await ping())) return notifyError('Open Source Download Manager is not running. Start it and try again.')
    const referer = info.frameUrl || tab?.url || null
    if (info.menuItemId === 'osdm-link') await sendToApp({ urls: [info.linkUrl], referer })
    if (info.menuItemId === 'osdm-media') {
      if (/^https?:/i.test(info.srcUrl || '')) await sendToApp({ urls: [info.srcUrl], referer })
      else await downloadVideo(tab, { frameUrl: info.frameUrl })
    }
    if (info.menuItemId === 'osdm-video') await downloadVideo(tab, { frameUrl: info.frameUrl })
    if (info.menuItemId === 'osdm-all' || info.menuItemId === 'osdm-selection') await pickLinks(tab, info.menuItemId === 'osdm-selection')
  } catch (err) {
    notifyError(err.message)
  }
})

// ---------- messages from the popup and the on-page video button ----------

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    const activeTab = async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]
    try {
      if (msg.type === 'status') {
        await restored
        const tab = await activeTab()
        const access = chrome.permissions?.contains ? await chrome.permissions.contains({ origins: ['<all_urls>'] }) : true
        reply({ app: await ping(), options: await getOptions(), media: (tab && media.get(tab.id)) || [], mediaSite: tab ? pageIsMediaSite(tab.url) : false, access })
      } else if (msg.type === 'save') {
        await chrome.storage.local.set(msg.options)
        reply({ ok: true })
      } else if (msg.type === 'send-page') {
        await downloadVideo(await activeTab())
        reply({ ok: true })
      } else if (msg.type === 'send-media') {
        await downloadVideo(await activeTab(), { pick: msg.item })
        reply({ ok: true })
      } else if (msg.type === 'send-links') {
        reply({ ok: true, count: await pickLinks(await activeTab(), false) })
      } else if (msg.type === 'video-click' && sender.tab) {
        if (!(await ping())) throw new Error('Open Source Download Manager is not running. Start it and try again.')
        await downloadVideo(sender.tab, { src: msg.src, frameUrl: sender.frameId ? sender.url : null })
        reply({ ok: true })
      } else if (msg.type === 'video-button') {
        reply({ show: (await getOptions()).videoButton })
      } else {
        reply({ error: 'unknown request' })
      }
    } catch (e) {
      if (msg.type === 'video-click') notifyError(e.message)
      reply({ error: e.message })
    }
  })()
  return true
})
