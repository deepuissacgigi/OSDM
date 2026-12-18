const $ = (id) => document.getElementById(id)
const send = (msg) => new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve))
const t = (key, ...subs) => chrome.i18n.getMessage(key, subs.map(String)) || key

for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n)

const fmtSize = (n) => {
  if (!n || n < 0) return ''
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++ }
  return `${n.toFixed(n < 10 && i ? 1 : 0)} ${u[i]}`
}
const fmtTime = (s) => {
  s = Math.round(s || 0)
  if (!s) return ''
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`
}

function nameOf (url) {
  try {
    const u = new URL(url)
    return decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || u.hostname)
  } catch { return url }
}

function showMsg (r, ok) {
  $('msg').textContent = r?.error ? r.error : ok
}

let state = { app: null }
let tab = 'page'
let pollTimer = null

// ---------- tabs ----------

function selectTab (name) {
  tab = name
  for (const b of document.querySelectorAll('nav button')) b.setAttribute('aria-selected', String(b.dataset.tab === name))
  for (const s of ['page', 'downloads', 'settings']) $('tab-' + s).hidden = s !== name
  clearInterval(pollTimer)
  if (name === 'downloads') {
    loadDownloads()
    pollTimer = setInterval(loadDownloads, 1000)
  }
}
for (const b of document.querySelectorAll('nav button')) b.onclick = () => selectTab(b.dataset.tab)

// ---------- status ----------

async function load () {
  state = await send({ type: 'status' })
  const { app, options, access, queued } = state
  const paired = !!app && (app.paired || app.pairing === false)
  $('status').textContent = !app ? t('statusOffline') : paired ? t('statusConnected', app.version) : t('statusUnpaired')
  $('status').classList.toggle('on', paired)
  $('bnAccess').style.display = access ? 'none' : 'block'
  $('bnOffline').style.display = app ? 'none' : 'block'
  $('offlineText').textContent = queued ? `${t('statusOffline')} · ${t('queuedNote', queued)}` : t('statusOffline')
  $('bnPair').style.display = app && !paired ? 'block' : 'none'

  for (const id of ['enabled', 'videoButton', 'magnetCapture', 'direct']) $(id).checked = !!options[id]
  for (const id of ['minSizeKB', 'onlyExt', 'skipExt', 'skipSites', 'port', 'speedKB', 'start', 'category']) $(id).value = options[id] ?? ''

  if (paired) {
    const ao = await send({ type: 'app-options' })
    if (ao?.accent) document.documentElement.style.setProperty('--accent', ao.accent)
    if (ao?.categories) {
      const sel = $('category')
      const cur = options.category || ''
      sel.querySelectorAll('option:not([value=""])').forEach((o) => o.remove())
      for (const c of ao.categories) sel.append(new Option(c, c))
      sel.value = cur
    }
  }
  renderMedia()
  const onVideoSite = state.mediaSite
  $('sendVideos').hidden = !onVideoSite
}

function renderMedia () {
  const list = $('media')
  list.textContent = ''
  for (const m of state.media || []) {
    const li = document.createElement('li')
    li.className = 'row'
    const info = document.createElement('div')
    info.className = 'info'
    const name = document.createElement('span')
    name.className = 'name'
    name.textContent = nameOf(m.url)
    name.title = m.url
    const meta = document.createElement('small')
    const tag = document.createElement('span')
    tag.className = 'tag'
    tag.textContent = m.kind === 'hls' ? t('streamHls') : m.kind === 'dash' ? t('streamDash') : (m.mime || 'file').split('/').pop().toUpperCase()
    meta.append(tag, ' ', fmtSize(m.size))
    info.append(name, meta)
    const variants = document.createElement('div')
    variants.className = 'variants'
    variants.hidden = true
    info.append(variants)
    const b = document.createElement('button')
    b.textContent = t('download')
    b.onclick = async () => showMsg(await send({ type: 'send-media', item: m, mediaOptions: mediaOptions() }), t('sentOk'))
    li.append(info, b)
    if (m.kind === 'hls') {
      const q = document.createElement('button')
      q.textContent = '▾'
      q.title = t('chooseQuality')
      q.setAttribute('aria-label', t('chooseQuality'))
      q.style.width = '28px'
      q.style.padding = '0'
      q.onclick = async () => {
        if (!variants.hidden) { variants.hidden = true; return }
        variants.hidden = false
        variants.textContent = t('checking')
        const r = await send({ type: 'variants', item: m })
        variants.textContent = ''
        if (r?.duration) meta.append(' · ' + fmtTime(r.duration))
        if (!r?.variants?.length) { variants.textContent = r?.error || '—'; return }
        for (const v of r.variants) {
          const vb = document.createElement('button')
          vb.textContent = v.label
          vb.onclick = async () => showMsg(await send({ type: 'send-media', item: { ...m, url: v.url } }), t('sentOk'))
          variants.append(vb)
        }
      }
      li.append(q)
    }
    list.append(li)
  }
  $('noMedia').style.display = (state.media || []).length ? 'none' : 'block'
  $('noMedia').textContent = state.mediaSite ? t('supportedSite') : t('noVideos')
}

function mediaOptions () {
  return { quality: $('quality').value, subtitles: $('optSubs').checked, thumbnail: $('optThumb').checked, playlist: $('optPlaylist').checked }
}

// ---------- actions on the page tab ----------

$('sendPage').onclick = async () => showMsg(await send({ type: 'send-page', mediaOptions: mediaOptions() }), t('sentOk'))
$('sendLinks').onclick = async () => {
  const r = await send({ type: 'send-links' })
  showMsg(r, t('linksSent', r?.count))
}
$('sendVideos').onclick = async () => {
  const r = await send({ type: 'send-links', videosOnly: true })
  showMsg(r, t('linksSent', r?.count))
}
$('checkQuality').onclick = async () => {
  $('fmtInfo').textContent = t('checking')
  const r = await send({ type: 'page-formats' })
  if (!r || r.error) { $('fmtInfo').textContent = r?.error || ''; return }
  const max = (r.heights || [])[0] || 0
  const tiers = OSDMRules.qualityTiers(max)
  for (const o of $('quality').querySelectorAll('option')) {
    const v = Number(o.value)
    o.hidden = Number.isFinite(v) && v > 0 && !tiers.includes(v)
  }
  if ($('quality').selectedOptions[0]?.hidden) $('quality').value = 'best'
  $('fmtInfo').textContent = t('qualitiesFound', [r.title, fmtTime(r.duration)].filter(Boolean).join(' · '), max || '?')
}

$('grant').onclick = async () => {
  // Browsers ask for website access only in response to a click.
  const ok = await chrome.permissions.request({ origins: ['<all_urls>'] })
  if (ok) load()
}
$('startApp').onclick = async () => { await send({ type: 'start-app' }); setTimeout(load, 3500) }
$('pairNow').onclick = async () => { await send({ type: 'pair' }); load() }

// ---------- downloads tab ----------

const STATUS = { downloading: 'stDownloading', connecting: 'stDownloading', queued: 'stQueued', paused: 'stPaused', seeding: 'stSeeding', error: 'stError', completed: 'stCompleted', 'awaiting-selection': 'stQueued' }

async function loadDownloads () {
  const r = await send({ type: 'downloads' })
  const list = $('dlist')
  if (!r || r.error) { list.textContent = ''; $('noDl').style.display = 'block'; $('noDl').textContent = r?.error || t('noDownloads'); return }
  $('noDl').textContent = t('noDownloads')
  $('noDl').style.display = r.items.length ? 'none' : 'block'
  list.textContent = ''
  for (const it of r.items) {
    const li = document.createElement('li')
    li.className = 'row'
    const info = document.createElement('div')
    info.className = 'info'
    const name = document.createElement('span')
    name.className = 'name'
    name.textContent = it.name
    name.title = it.name
    const meta = document.createElement('small')
    const pct = it.size > 0 ? Math.min(100, Math.floor((it.downloaded / it.size) * 100)) : 0
    meta.textContent = [t(STATUS[it.status] || 'stQueued'), it.size > 0 ? `${pct}%` : '', it.speed > 0 ? fmtSize(it.speed) + '/s' : ''].filter(Boolean).join(' · ')
    info.append(name, meta)
    if (it.status === 'downloading' && it.size > 0) {
      const bar = document.createElement('div')
      bar.className = 'bar'
      const fill = document.createElement('i')
      fill.style.width = pct + '%'
      bar.append(fill)
      info.append(bar)
    }
    li.append(info)
    const btn = (label, action) => {
      const b = document.createElement('button')
      b.textContent = label
      b.onclick = async () => { await send({ type: 'action', action, id: it.id }); loadDownloads() }
      return b
    }
    if (['downloading', 'connecting', 'queued', 'seeding'].includes(it.status)) li.append(btn(t('pause'), 'pause'))
    else if (['paused', 'error'].includes(it.status)) li.append(btn(t('resume'), 'resume'))
    else if (it.status === 'completed') li.append(btn(t('openFolder'), 'open-folder'))
    list.append(li)
  }
}
$('pauseAll').onclick = async () => { await send({ type: 'action', action: 'pause-all' }); loadDownloads() }
$('resumeAll').onclick = async () => { await send({ type: 'action', action: 'resume-all' }); loadDownloads() }

// ---------- settings tab ----------

function save () {
  send({
    type: 'save',
    options: {
      enabled: $('enabled').checked,
      videoButton: $('videoButton').checked,
      magnetCapture: $('magnetCapture').checked,
      direct: $('direct').checked,
      category: $('category').value,
      start: $('start').value,
      speedKB: Number($('speedKB').value) || 0,
      minSizeKB: Number($('minSizeKB').value) || 0,
      onlyExt: $('onlyExt').value,
      skipExt: $('skipExt').value,
      skipSites: $('skipSites').value,
      port: Number($('port').value) || 17788
    }
  })
}
for (const id of ['enabled', 'videoButton', 'magnetCapture', 'direct', 'category', 'start', 'speedKB', 'minSizeKB', 'onlyExt', 'skipExt', 'skipSites', 'port']) $(id).addEventListener('change', save)

window.addEventListener('pagehide', () => clearInterval(pollTimer))
load()
