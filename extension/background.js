// Open Source Download Manager browser extension (Chrome, Edge, Firefox).
// Hands downloads, videos and links over to the desktop app.
if (typeof importScripts === 'function') importScripts('rules.js') // Firefox lists rules.js in the manifest instead

const t = (key, ...subs) => chrome.i18n.getMessage(key, subs.map(String)) || key

const DEFAULTS = {
  enabled: true, port: 17788, token: '',
  minSizeKB: 0, skipExt: '', onlyExt: '', skipSites: '',
  videoButton: true, magnetCapture: true,
  direct: false, category: '', start: '', speedKB: 0
}
const ALL_SITES = { origins: ['<all_urls>'] }

async function getOptions () {
  return { ...DEFAULTS, ...(await chrome.storage.local.get(Object.keys(DEFAULTS))) }
}

// ---------- talking to the app ----------

class AppError extends Error {
  constructor (message, code) { super(message); this.code = code }
}

async function appFetch (path, { method = 'GET', body, timeout = 8000 } = {}) {
  const o = await getOptions()
  const headers = { 'X-OSDM': '1' }
  if (body) headers['Content-Type'] = 'application/json'
  if (o.token) headers['X-OSDM-Token'] = o.token
  let r
  try {
    r = await fetch(`http://127.0.0.1:${o.port}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout) })
  } catch {
    throw new AppError(t('errNotRunning'), 'offline')
  }
  if (r.status === 401) throw new AppError(t('errPair'), 'pair')
  if (!r.ok) throw new AppError(`the app responded ${r.status}`, 'http')
  return r.json()
}

async function ping () {
  try { return await appFetch('/ping', { timeout: 1500 }) } catch { return null }
}

let lastPairTry = 0
/** Ask the app to approve this browser. Interactive: the user sees a dialog in the app. */
async function pair () {
  if (Date.now() - lastPairTry < 4000) return false
  lastPairTry = Date.now()
  const o = await getOptions()
  try {
    const r = await fetch(`http://127.0.0.1:${o.port}/pair`, { method: 'POST', headers: { 'X-OSDM': '1', 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(120000) })
    if (!r.ok) return false
    const { token } = await r.json()
    if (!token) return false
    await chrome.storage.local.set({ token })
    return true
  } catch { return false }
}

/** Call the app; when it says this browser is not approved yet, ask once and retry. */
async function callApp (path, init) {
  try {
    return await appFetch(path, init)
  } catch (err) {
    if (err.code !== 'pair') throw err
    if (!(await pair())) throw new AppError(t('errPair'), 'pair')
    return appFetch(path, init)
  }
}

// ---------- cookies and options added to every send ----------

async function hasAccess () {
  try { return chrome.permissions?.contains ? await chrome.permissions.contains(ALL_SITES) : true } catch { return false }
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

async function decorate (payload) {
  const o = await getOptions()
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
  // The popup's "send to" choices apply to everything the extension sends.
  if (!payload.grab) {
    if (o.category && !payload.category) payload.category = o.category
    if (['now', 'queue', 'paused'].includes(o.start) && !payload.start) payload.start = o.start
    if (o.speedKB > 0 && !payload.speedLimit) payload.speedLimit = o.speedKB * 1024
    if (o.direct && !payload.confirm) payload.direct = true
  }
  return payload
}

// Links that could not be sent because the app was closed wait here.
async function getQueue () { return (await chrome.storage.local.get('queue')).queue || [] }
async function setQueue (queue) { await chrome.storage.local.set({ queue: queue.slice(-50) }) }

async function sendToApp (payload, { queue = true } = {}) {
  await decorate(payload)
  try {
    return await callApp('/add', { method: 'POST', body: payload })
  } catch (err) {
    if (err.code === 'offline' && queue && !payload.grab) {
      await setQueue([...(await getQueue()), payload])
      const e = new AppError(t('errQueued'), 'queued')
      throw e
    }
    throw err
  }
}

let flushing = false
async function flushQueue () {
  if (flushing) return 0
  flushing = true
  try {
    const q = await getQueue()
    if (!q.length || !(await ping())) return 0
    let sent = 0
    const left = []
    for (const p of q) {
      try { await callApp('/add', { method: 'POST', body: p }); sent++ } catch (err) { if (err.code === 'offline' || err.code === 'pair') left.push(p) }
    }
    await setQueue(left)
    if (sent) notify(t('sentQueued', sent))
    return sent
  } finally { flushing = false }
}

function notify (message) {
  chrome.notifications.create({ type: 'basic', iconUrl: 'icons/icon48.png', title: t('extName'), message })
}

// ---------- download interception ----------

const handled = new Set()
const bypass = new Set() // URLs handed back to the browser after the app refused them
let bypassUntil = 0 // set when the user holds Alt while clicking
const posts = new Map() // URLs the browser fetched with POST: they cannot be replayed by the app

chrome.downloads.onCreated.addListener(async (item) => {
  const opts = await getOptions()
  if (!opts.enabled) return
  const url = item.finalUrl || item.url
  if (!/^https?:/i.test(url) || handled.has(item.id)) return
  if (bypass.delete(url)) return
  if (Date.now() < bypassUntil) return
  if (!(await hasAccess())) return // without site access we cannot pass the sign-in cookies: the browser keeps the download
  const fromPost = (u) => u && posts.has(u) && Date.now() - posts.get(u) < 60000
  if (fromPost(item.url) || fromPost(item.finalUrl)) return
  const decision = OSDMRules.shouldTake(opts, { url, filename: item.filename, fileSize: item.fileSize || item.totalBytes })
  if (!decision.take) return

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
    }, { queue: false })
  } catch (err) {
    notify(t('errHandover', err.message))
    bypass.add(url)
    chrome.downloads.download({ url }) // fall back to the browser
  }
})

function watchPosts () {
  try {
    if (chrome.webRequest.onBeforeRequest.hasListener(onBeforeRequest)) return
    chrome.webRequest.onBeforeRequest.addListener(onBeforeRequest, { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame'] })
  } catch { /* no site access yet */ }
}
function onBeforeRequest (d) {
  if (d.method !== 'POST') return
  posts.set(d.url, Date.now())
  if (posts.size > 50) for (const [u, at] of posts) if (Date.now() - at > 60000) posts.delete(u)
}
watchPosts()

// ---------- video and stream detection ----------

const MEDIA_SITES = /(^|\.)(youtube\.com|youtu\.be|vimeo\.com|dailymotion\.com|twitch\.tv|x\.com|twitter\.com|tiktok\.com|instagram\.com|facebook\.com|soundcloud\.com|reddit\.com|bilibili\.com|bandcamp\.com|rumble\.com|odysee\.com|streamable\.com|kick\.com)$/i
const STREAM_EXT = /\.(m3u8|mpd)(\?|#|$)/i
const FILE_EXT = /\.(mp4|m4v|webm|mkv|mov|avi|flv|mp3|m4a|aac|ogg|oga|opus|flac|wav)(\?|#|$)/i
const SEGMENT = /\.(ts|m4s|vtt|webvtt)(\?|#|$)|[?&](range|bytes)=|\/seg(ment)?[-_]?\d+|\/frag(ment)?[-_]?\d+|googlevideo\.com|\/videoplayback/i
const MIN_FILE = 512 * 1024

const media = new Map() // tabId -> [{ url, kind, mime, size, at }]
let persistTimer = null
let activeCount = 0 // downloads running in the app, for the toolbar badge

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

/** Blue number = videos found on this tab; green = downloads running in the app. */
function setBadge (tabId) {
  const n = media.get(tabId)?.length || 0
  const text = n ? String(n) : activeCount ? String(activeCount) : ''
  const color = n ? '#2f6bff' : '#16a34a'
  Promise.resolve(chrome.action.setBadgeText({ tabId, text })).catch(() => {})
  Promise.resolve(chrome.action.setBadgeBackgroundColor({ tabId, color })).catch(() => {})
}

async function refreshActive () {
  try {
    const r = await appFetch('/downloads', { timeout: 1500 })
    activeCount = r.totals?.active || 0
  } catch { activeCount = 0 }
  const tabs = await chrome.tabs.query({ active: true }).catch(() => [])
  for (const tab of tabs) setBadge(tab.id)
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

function onHeaders (d) {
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
}
function watchMedia () {
  try {
    if (chrome.webRequest.onHeadersReceived.hasListener(onHeaders)) return
    chrome.webRequest.onHeadersReceived.addListener(onHeaders, { urls: ['<all_urls>'] }, ['responseHeaders'])
  } catch { /* no site access yet */ }
}
watchMedia()

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading' && info.url) {
    media.delete(tabId)
    persist()
  }
  if (info.status) setBadge(tabId)
})
chrome.tabs.onActivated.addListener(({ tabId }) => { setBadge(tabId); refreshActive() })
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

/** Send the video playing in a tab (or frame) to the app. `mediaOptions` carries quality, subtitles… */
async function downloadVideo (tab, { src, frameUrl, pick, mediaOptions } = {}) {
  await restored
  const pageUrl = tab.url
  const title = tab.title || null
  const list = media.get(tab.id) || []
  const referer = frameUrl || pageUrl
  const m = mediaOptions ? { mediaOptions } : {}
  // Known video sites: let yt-dlp work from the page address (best quality, proper title).
  if (!pick && pageIsMediaSite(pageUrl)) return sendToApp({ urls: [pageUrl], referer: pageUrl, media: true, title, ...m })
  if (!pick && frameUrl && pageIsMediaSite(frameUrl)) return sendToApp({ urls: [frameUrl], referer: pageUrl, media: true, title, ...m })
  let chosen = pick
  if (!chosen && src && /^https?:/i.test(src)) chosen = { url: src, kind: STREAM_EXT.test(src) ? 'hls' : 'file' }
  if (!chosen) chosen = bestStream(list)
  if (!chosen) return sendToApp({ urls: [pageUrl], referer: pageUrl, media: true, title, ...m }) // let yt-dlp try the page
  if (chosen.kind === 'file') {
    const ext = (FILE_EXT.exec(chosen.url) || [])[1] || (chosen.mime?.startsWith('audio/') ? 'mp3' : 'mp4')
    return sendToApp({ urls: [chosen.url], referer, filename: safeName(title, ext) })
  }
  return sendToApp({ urls: [chosen.url], referer, media: true, title, ...m })
}

/** Resolutions offered by an HLS master playlist, fetched with the page's cookies. */
async function streamVariants (item, tab) {
  if (item.kind !== 'hls') return { variants: [], duration: 0 }
  const r = await fetch(item.url, { credentials: 'include', signal: AbortSignal.timeout(8000), referrer: tab?.url })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  const text = (await r.text()).slice(0, 2 * 1024 * 1024)
  return { variants: OSDMRules.parseHls(text, item.url), duration: OSDMRules.hlsDuration(text) }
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

async function pickLinks (tab, selectionOnly, videosOnly = false) {
  let links = await collectLinks(tab.id, selectionOnly)
  if (videosOnly) links = links.filter((l) => OSDMRules.isVideoLink(l.url))
  if (!links.length) throw new AppError(t('errNoLinks'), 'none')
  await sendToApp({ urls: links.map((l) => l.url), links, grab: true, referer: tab.url, title: tab.title })
  return links.length
}

// ---------- context menus ----------

function createMenus () {
  chrome.contextMenus.removeAll(() => {
    const all = ['link', 'video', 'audio', 'image', 'page', 'selection']
    chrome.contextMenus.create({ id: 'osdm', title: t('menuRoot'), contexts: all })
    const add = (id, title, contexts) => chrome.contextMenus.create({ id, parentId: 'osdm', title, contexts })
    add('osdm-link', t('menuLink'), ['link'])
    add('osdm-link-ask', t('menuLinkAsk'), ['link'])
    add('osdm-media', t('menuMedia'), ['video', 'audio', 'image'])
    add('osdm-video', t('menuVideo'), ['page', 'video'])
    add('osdm-all', t('menuAll'), ['page'])
    add('osdm-selection', t('menuSelection'), ['selection'])
  })
}
chrome.runtime.onInstalled.addListener((d) => {
  createMenus()
  syncContentScripts()
  if (d.reason === 'install') chrome.tabs.create({ url: chrome.runtime.getURL('welcome.html') })
})
chrome.runtime.onStartup.addListener(() => { createMenus(); syncContentScripts(); flushQueue(); refreshActive() })

async function guarded (fn) {
  try {
    return await fn()
  } catch (err) {
    notify(err.message)
    return null
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => guarded(async () => {
  const referer = info.frameUrl || tab?.url || null
  const id = info.menuItemId
  if (id === 'osdm-link') await sendToApp({ urls: [info.linkUrl], referer })
  if (id === 'osdm-link-ask') await sendToApp({ urls: [info.linkUrl], referer, confirm: true })
  if (id === 'osdm-media') {
    if (/^https?:/i.test(info.srcUrl || '')) await sendToApp({ urls: [info.srcUrl], referer })
    else await downloadVideo(tab, { frameUrl: info.frameUrl })
  }
  if (id === 'osdm-video') await downloadVideo(tab, { frameUrl: info.frameUrl })
  if (id === 'osdm-all' || id === 'osdm-selection') await pickLinks(tab, id === 'osdm-selection')
}))

// ---------- keyboard shortcuts ----------

chrome.commands?.onCommand.addListener((command) => guarded(async () => {
  const tab = (await chrome.tabs.query({ active: true, currentWindow: true }))[0]
  if (!tab) return
  if (command === 'send-video') await downloadVideo(tab)
  if (command === 'pick-links') await pickLinks(tab, false)
}))

// ---------- site access (optional permission) and on-page script ----------

async function syncContentScripts () {
  if (!chrome.scripting?.registerContentScripts) return
  const granted = await hasAccess()
  let existing = []
  try { existing = await chrome.scripting.getRegisteredContentScripts({ ids: ['osdm-cs'] }) } catch { /* none */ }
  try {
    if (granted && !existing.length) {
      await chrome.scripting.registerContentScripts([{ id: 'osdm-cs', matches: ['http://*/*', 'https://*/*'], js: ['content.js'], runAt: 'document_idle', allFrames: true, persistAcrossSessions: true }])
    } else if (!granted && existing.length) {
      await chrome.scripting.unregisterContentScripts({ ids: ['osdm-cs'] })
    }
  } catch { /* already registered */ }
  if (granted) { watchMedia(); watchPosts() }
}
chrome.permissions?.onAdded?.addListener(syncContentScripts)
chrome.permissions?.onRemoved?.addListener(syncContentScripts)

chrome.alarms?.create('osdm-tick', { periodInMinutes: 1 })
chrome.alarms?.onAlarm.addListener((a) => { if (a.name === 'osdm-tick') { flushQueue(); refreshActive() } })

// ---------- messages from the popup and the on-page script ----------

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    const activeTab = async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]
    try {
      if (msg.type === 'status') {
        await restored
        const tab = await activeTab()
        const app = await ping()
        if (app) flushQueue()
        reply({
          app, options: await getOptions(), media: (tab && media.get(tab.id)) || [], mediaSite: tab ? pageIsMediaSite(tab.url) : false,
          access: await hasAccess(), queued: (await getQueue()).length, tabUrl: tab?.url || ''
        })
      } else if (msg.type === 'save') {
        await chrome.storage.local.set(msg.options)
        reply({ ok: true })
      } else if (msg.type === 'pair') {
        reply({ ok: await pair() })
      } else if (msg.type === 'start-app') {
        const tab = await chrome.tabs.create({ url: 'osdm://start', active: false })
        setTimeout(() => chrome.tabs.remove(tab.id).catch(() => {}), 2500)
        reply({ ok: true })
      } else if (msg.type === 'downloads') {
        const r = await callApp('/downloads', { timeout: 3000 })
        activeCount = r.totals?.active || 0
        reply(r)
      } else if (msg.type === 'app-options') {
        reply(await callApp('/options', { timeout: 3000 }))
      } else if (msg.type === 'action') {
        reply(await callApp('/action', { method: 'POST', body: { action: msg.action, id: msg.id } }))
      } else if (msg.type === 'page-formats') {
        const tab = await activeTab()
        reply(await callApp('/formats', { method: 'POST', body: { url: tab.url }, timeout: 70000 }))
      } else if (msg.type === 'variants') {
        reply(await streamVariants(msg.item, await activeTab()))
      } else if (msg.type === 'send-page') {
        await downloadVideo(await activeTab(), { mediaOptions: msg.mediaOptions })
        reply({ ok: true })
      } else if (msg.type === 'send-media') {
        await downloadVideo(await activeTab(), { pick: msg.item, mediaOptions: msg.mediaOptions })
        reply({ ok: true })
      } else if (msg.type === 'send-links') {
        reply({ ok: true, count: await pickLinks(await activeTab(), false, !!msg.videosOnly) })
      } else if (msg.type === 'video-click' && sender.tab) {
        await downloadVideo(sender.tab, { src: msg.src, frameUrl: sender.frameId ? sender.url : null })
        reply({ ok: true })
      } else if (msg.type === 'bypass') {
        bypassUntil = Date.now() + 4000
        reply({ ok: true })
      } else if (msg.type === 'send-magnet' && sender.tab) {
        await sendToApp({ urls: [msg.url], referer: sender.tab.url, confirm: true })
        reply({ ok: true })
      } else if (msg.type === 'page-settings') {
        const o = await getOptions()
        reply({ video: o.videoButton, magnet: o.magnetCapture })
      } else {
        reply({ error: 'unknown request' })
      }
    } catch (e) {
      if (['video-click', 'send-magnet'].includes(msg.type)) notify(e.message)
      reply({ error: e.message, code: e.code })
    }
  })()
  return true
})
