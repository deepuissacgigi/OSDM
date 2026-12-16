// OSDM browser extension: hands downloads over to the OSDM desktop app.
const DEFAULTS = { enabled: true, port: 17788, minSizeKB: 0, skipExt: '' }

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

async function cookiesFor (url) {
  try {
    const list = await chrome.cookies.getAll({ url })
    return list.map((c) => `${c.name}=${c.value}`).join('; ')
  } catch {
    return ''
  }
}

async function sendToOsdm (payload) {
  const first = payload.urls?.[0] || payload.url
  if (first && /^https?:/i.test(first) && !payload.cookies) payload.cookies = await cookiesFor(first)
  payload.userAgent = navigator.userAgent
  const r = await fetch(await endpoint('/add'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-OSDM': '1' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000)
  })
  if (!r.ok) throw new Error(`OSDM responded ${r.status}`)
  return r.json()
}

function notifyError (message) {
  chrome.notifications.create({ type: 'basic', iconUrl: 'icons/icon48.png', title: 'Open Source Download Manager', message })
}

// ---------- download interception ----------

const handled = new Set()

chrome.downloads.onCreated.addListener(async (item) => {
  const opts = await getOptions()
  if (!opts.enabled) return
  const url = item.finalUrl || item.url
  if (!/^https?:/i.test(url) || handled.has(item.id)) return
  if (opts.minSizeKB > 0 && item.fileSize > 0 && item.fileSize < opts.minSizeKB * 1024) return
  const ext = (item.filename || url).split(/[?#]/)[0].split('.').pop().toLowerCase()
  const skip = opts.skipExt.split(/[\s,]+/).map((x) => x.replace(/^\./, '').toLowerCase()).filter(Boolean)
  if (skip.includes(ext)) return

  const app = await ping()
  if (!app) return // OSDM not running: let the browser download normally.
  handled.add(item.id)
  try {
    await chrome.downloads.cancel(item.id)
    await chrome.downloads.erase({ id: item.id })
  } catch { /* already finished */ }
  try {
    await sendToOsdm({
      urls: [url],
      referer: item.referrer || null,
      filename: item.filename ? item.filename.split(/[\\/]/).pop() : null,
      fileSize: item.fileSize || item.totalBytes || 0,
      mime: item.mime || null
    })
  } catch (err) {
    notifyError('Could not hand the download to OSDM: ' + err.message)
    chrome.downloads.download({ url }) // fall back to the browser
  }
})

// ---------- context menus ----------

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'osdm-link', title: 'Download link with OSDM', contexts: ['link'] })
    chrome.contextMenus.create({ id: 'osdm-media', title: 'Download this media with OSDM', contexts: ['video', 'audio', 'image'] })
    chrome.contextMenus.create({ id: 'osdm-all', title: 'Download all links with OSDM', contexts: ['page'] })
    chrome.contextMenus.create({ id: 'osdm-selection', title: 'Download selected links with OSDM', contexts: ['selection'] })
    chrome.contextMenus.create({ id: 'osdm-video', title: 'Download video from this page with OSDM', contexts: ['page', 'video'] })
  })
})

async function collectLinks (tabId, selectionOnly) {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [selectionOnly],
    func: (onlySelection) => {
      let anchors = [...document.querySelectorAll('a[href]')]
      if (onlySelection) {
        const sel = window.getSelection()
        anchors = anchors.filter((a) => sel && sel.containsNode(a, true))
      }
      return [...new Set(anchors.map((a) => a.href).filter((h) => /^(https?:|ftps?:|magnet:)/i.test(h)))]
    }
  })
  return res?.result || []
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  try {
    if (!(await ping())) return notifyError('OSDM is not running. Start OSDM and try again.')
    const referer = tab?.url || null
    if (info.menuItemId === 'osdm-link') await sendToOsdm({ urls: [info.linkUrl], referer })
    if (info.menuItemId === 'osdm-media') await sendToOsdm({ urls: [info.srcUrl], referer })
    if (info.menuItemId === 'osdm-video') await sendToOsdm({ urls: [tab.url], referer, media: true, title: tab.title })
    if (info.menuItemId === 'osdm-all' || info.menuItemId === 'osdm-selection') {
      const links = await collectLinks(tab.id, info.menuItemId === 'osdm-selection')
      if (!links.length) return notifyError('No links found.')
      await sendToOsdm({ urls: links, referer })
    }
  } catch (err) {
    notifyError(err.message)
  }
})

// ---------- popup messages ----------

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    if (msg.type === 'status') reply({ app: await ping(), options: await getOptions() })
    else if (msg.type === 'save') { await chrome.storage.local.set(msg.options); reply({ ok: true }) } else if (msg.type === 'send-page') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
      try { await sendToOsdm({ urls: [tab.url], referer: tab.url, media: true, title: tab.title }); reply({ ok: true }) } catch (e) { reply({ error: e.message }) }
    } else if (msg.type === 'send-links') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
      try {
        const links = await collectLinks(tab.id, false)
        if (!links.length) return reply({ error: 'No links on this page' })
        await sendToOsdm({ urls: links, referer: tab.url })
        reply({ ok: true, count: links.length })
      } catch (e) { reply({ error: e.message }) }
    }
  })()
  return true
})
