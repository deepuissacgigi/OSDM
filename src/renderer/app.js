/* global icon, hydrateIcons */
const api = window.osdm
const $ = (s, r = document) => r.querySelector(s)
const $$ = (s, r = document) => [...r.querySelectorAll(s)]

const state = {
  items: [],
  byId: new Map(),
  totals: { down: 0, up: 0, active: 0 },
  settings: {},
  filter: 'all',
  search: '',
  sort: { key: 'addedAt', desc: true },
  selected: new Set(),
  anchor: null,
  detailTab: 'general',
  detailsOpen: false,
  version: '',
  extensionDir: ''
}
const rowEls = new Map()

// ---------------- formatting ----------------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
function fmtBytes (b) {
  if (b == null || b < 0) return '—'
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++ }
  return `${b.toFixed(i && b < 100 ? 1 : 0)} ${u[i]}`
}
const fmtSpeed = (b) => (b > 0 ? fmtBytes(b) + '/s' : '')
function fmtEta (s) {
  if (s == null || !isFinite(s)) return ''
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`
}
function fmtDate (t) {
  if (!t) return ''
  const d = new Date(t)
  const today = new Date()
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' })
}
const STATUS_LABEL = {
  queued: 'Queued', connecting: 'Connecting', downloading: 'Downloading', verifying: 'Verifying', processing: 'Processing',
  paused: 'Paused', completed: 'Completed', error: 'Failed', seeding: 'Seeding', scheduled: 'Scheduled', 'awaiting-selection': 'Choose files'
}
const ACTIVE = new Set(['connecting', 'downloading', 'verifying', 'processing', 'awaiting-selection'])
const progressOf = (i) => (i.status === 'completed' || i.status === 'seeding' ? 1 : i.size > 0 ? i.downloaded / i.size : 0)

// ---------------- theme ----------------

function applyTheme (darkFromSystem) {
  document.body.classList.toggle('compact', state.settings.density === 'compact')
  const t = state.settings.theme || 'system'
  const dark = t === 'dark' || (t === 'system' && darkFromSystem)
  document.documentElement.classList.toggle('dark', dark)
}
let systemDark = false

// ---------------- toasts ----------------

function toast (msg, kind = '') {
  const el = document.createElement('div')
  el.className = 'toast ' + kind
  el.textContent = msg
  $('#toasts').appendChild(el)
  setTimeout(() => el.remove(), 4200)
}

// ---------------- list rendering ----------------

function matchesFilter (i) {
  const f = state.filter
  if (f === 'active' && !ACTIVE.has(i.status)) return false
  if (f === 'queued' && i.status !== 'queued') return false
  if (f === 'completed' && !(i.status === 'completed' || i.status === 'seeding')) return false
  if (f === 'paused' && i.status !== 'paused') return false
  if (f === 'error' && i.status !== 'error') return false
  if (f === 'seeding' && i.status !== 'seeding') return false
  if (f === 'scheduled' && !(i.status === 'scheduled' || i.scheduled)) return false
  if (f.startsWith('cat:') && i.category !== f.slice(4)) return false
  if (state.search) {
    const q = state.search.toLowerCase()
    if (!String(i.filename).toLowerCase().includes(q) && !String(i.url).toLowerCase().includes(q)) return false
  }
  return true
}

function sortValue (i, key) {
  if (key === 'progress') return progressOf(i)
  if (key === 'eta') return i.eta ?? Infinity
  if (key === 'filename') return String(i.filename || '').toLowerCase()
  if (key === 'status') return STATUS_LABEL[i.status] || i.status
  return i[key] ?? 0
}

function visibleItems () {
  const { key, desc } = state.sort
  return state.items.filter(matchesFilter).sort((a, b) => {
    const x = sortValue(a, key)
    const y = sortValue(b, key)
    const r = x < y ? -1 : x > y ? 1 : 0
    return desc ? -r : r
  })
}

function buildRow (i) {
  const tr = document.createElement('tr')
  tr.dataset.id = i.id
  tr.innerHTML = `
    <td data-col="name"><div class="name">${icon('cat-' + (i.category || 'Other'), i.category || 'Other')}<span class="fn"></span><span class="row-actions"></span></div></td>
    <td data-col="size" class="num size"></td>
    <td data-col="progress"><div class="prog"><div class="bar"><div></div></div><small></small></div></td>
    <td data-col="speed" class="num speed"></td>
    <td data-col="eta" class="num eta"></td>
    <td data-col="status"><span class="badge"></span></td>
    <td data-col="added" class="num added"></td>`
  applyColumnVisibility(tr)
  tr.querySelector('.row-actions').addEventListener('mousedown', (e) => e.stopPropagation())
  tr.querySelector('.row-actions').addEventListener('dblclick', (e) => e.stopPropagation())
  tr.querySelector('.row-actions').addEventListener('click', (e) => {
    const b = e.target.closest('button')
    if (b) rowAction(i.id, b.dataset.act)
  })
  tr.addEventListener('mousedown', (e) => onRowMouseDown(e, i.id))
  tr.addEventListener('dblclick', () => onRowDblClick(i.id))
  tr.addEventListener('contextmenu', (e) => { e.preventDefault(); if (!state.selected.has(i.id)) selectOnly(i.id); showContextMenu(e.clientX, e.clientY) })
  return tr
}

function updateRow (tr, i) {
  const set = (sel, text) => { const el = tr.querySelector(sel); if (el.textContent !== text) el.textContent = text }
  set('.fn', i.filename || i.url)
  tr.querySelector('.fn').title = i.error ? `${i.filename}\n${i.error}` : i.filename
  const cat = tr.querySelector('.name .ic')
  if (!cat.classList.contains(i.category || 'Other')) cat.outerHTML = icon('cat-' + (i.category || 'Other'), i.category || 'Other')
  set('.size', i.size > 0 ? fmtBytes(i.size) : (i.downloaded > 0 ? fmtBytes(i.downloaded) : '—'))
  const p = progressOf(i)
  const bar = tr.querySelector('.bar')
  bar.classList.toggle('indet', ACTIVE.has(i.status) && !(i.size > 0))
  bar.firstElementChild.style.width = (p * 100).toFixed(1) + '%'
  set('.prog small', i.size > 0 || i.status === 'completed' ? Math.floor(p * 100) + '%' : '')
  const speed = i.status === 'seeding' ? (i.uploadSpeed ? '↑ ' + fmtSpeed(i.uploadSpeed) : '') : fmtSpeed(i.speed)
  set('.speed', speed)
  set('.eta', ACTIVE.has(i.status) ? fmtEta(i.eta) : '')
  const badge = tr.querySelector('.badge')
  let label = STATUS_LABEL[i.status] || i.status
  if (i.status === 'downloading' && i.type === 'torrent') label += ` (${i.peers} peers)`
  else if (i.status === 'downloading' && i.connections > 1) label += ` ×${i.connections}`
  else if (i.status === 'error' && i.retryable && state.settings.autoRetry && i.autoRetries < (state.settings.autoRetryMax ?? 5)) label = 'Failed · will retry'
  else if (i.status === 'completed' && i.scan === 'scanning') label = 'Scanning…'
  else if (i.status === 'completed' && i.scan === 'threat') label = 'Threat found'
  else if (i.status === 'completed' && i.extract === 'extracting') label = 'Extracting…'
  else if (i.status === 'completed' && i.extract === 'done') label = 'Completed · extracted'
  else if (i.status === 'completed' && i.extract === 'failed') label = 'Completed · not extracted'
  if (badge.textContent !== label) badge.textContent = label
  badge.className = 'badge ' + (i.scan === 'threat' ? 'error' : i.status)
  const actKey = i.status + '|' + (i.type === 'torrent')
  const actions = tr.querySelector('.row-actions')
  if (actions.dataset.key !== actKey) {
    actions.dataset.key = actKey
    const btn = (act, ic, title) => `<button data-act="${act}" title="${title}">${icon(ic)}</button>`
    let html = ''
    if (ACTIVE.has(i.status) || i.status === 'queued' || i.status === 'seeding') html += btn('pause', 'pause', i.status === 'seeding' ? 'Stop seeding' : 'Pause')
    else if (['paused', 'error', 'scheduled'].includes(i.status)) html += btn('resume', 'play', 'Resume')
    if (i.status === 'completed' || i.status === 'seeding') html += btn('open', 'file', 'Open')
    if (i.status === 'awaiting-selection') html += btn('files', 'list', 'Choose files')
    html += btn('folder', 'folder', 'Show in folder')
    actions.innerHTML = html
  }
  set('.added', fmtDate(i.addedAt))
  tr.dataset.status = i.status
  tr.classList.toggle('sel', state.selected.has(i.id))
}

// ---------------- columns ----------------

const COL_DEFAULT = { size: 90, progress: 170, speed: 96, eta: 84, status: 160, added: 96 }
const COL_NAMES = { size: 'Size', progress: 'Progress', speed: 'Speed', eta: 'Time left', status: 'Status', added: 'Added' }
let colPrefs = {}
try { colPrefs = JSON.parse(localStorage.getItem('osdm.columns') || '{}') } catch { colPrefs = {} }
colPrefs.widths ||= {}
colPrefs.hidden ||= []
let justResized = false

const saveColumns = () => localStorage.setItem('osdm.columns', JSON.stringify(colPrefs))

function applyColumnVisibility (tr) {
  const hidden = new Set(colPrefs.hidden)
  tr.querySelectorAll('td[data-col]').forEach((td) => td.classList.toggle('col-hidden', hidden.has(td.dataset.col)))
}

function applyColumns () {
  const hidden = new Set(colPrefs.hidden)
  for (const th of $$('.list th[data-col]')) {
    const key = th.dataset.col
    if (key === 'name') continue
    th.style.width = (colPrefs.widths[key] || COL_DEFAULT[key]) + 'px'
    th.classList.toggle('col-hidden', hidden.has(key))
  }
  for (const tr of rowEls.values()) applyColumnVisibility(tr)
}

function setupColumnResizing () {
  for (const grip of $$('.list th .grip')) {
    grip.addEventListener('click', (e) => e.stopPropagation())
    grip.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      const th = grip.parentElement
      const key = th.dataset.col
      const startX = e.clientX
      const startW = th.getBoundingClientRect().width
      document.body.classList.add('resizing')
      const move = (ev) => {
        // The grip sits on the column's left edge: dragging left widens it.
        const w = Math.max(48, Math.min(600, Math.round(startW - (ev.clientX - startX))))
        th.style.width = w + 'px'
        colPrefs.widths[key] = w
      }
      const up = () => {
        document.body.classList.remove('resizing')
        window.removeEventListener('mousemove', move)
        window.removeEventListener('mouseup', up)
        justResized = true
        setTimeout(() => { justResized = false }, 50)
        saveColumns()
      }
      window.addEventListener('mousemove', move)
      window.addEventListener('mouseup', up)
    })
  }
  $('.list thead').addEventListener('contextmenu', (e) => {
    e.preventDefault()
    const entries = Object.keys(COL_NAMES).map((key) => ({
      label: COL_NAMES[key],
      icon: colPrefs.hidden.includes(key) ? 'x' : 'check',
      run: () => {
        colPrefs.hidden = colPrefs.hidden.includes(key) ? colPrefs.hidden.filter((k) => k !== key) : [...colPrefs.hidden, key]
        saveColumns()
        applyColumns()
      }
    }))
    entries.push('-', { label: 'Reset columns', icon: 'refresh', run: () => { colPrefs = { widths: {}, hidden: [] }; saveColumns(); applyColumns() } })
    openMenu(e.clientX, e.clientY, entries)
  })
}

// ---------------- speed graph & disk space ----------------

const SPEED_SAMPLES = 240 // 2 minutes at 2 samples per second

function pushSpeedSample (totals) {
  state.speedHistory ||= []
  state.speedHistory.push([totals.down || 0, totals.up || 0])
  if (state.speedHistory.length > SPEED_SAMPLES) state.speedHistory.splice(0, state.speedHistory.length - SPEED_SAMPLES)
  drawSpeedGraph()
}

function drawSpeedGraph () {
  const c = $('#speedGraph')
  if (!c) return
  const dpr = devicePixelRatio || 1
  const w = c.clientWidth * dpr
  const h = c.clientHeight * dpr
  if (c.width !== w) c.width = w
  if (c.height !== h) c.height = h
  const ctx = c.getContext('2d')
  ctx.clearRect(0, 0, w, h)
  const data = state.speedHistory || []
  if (data.length < 2) return
  const max = Math.max(1, ...data.map(([d, u]) => Math.max(d, u)))
  const css = getComputedStyle(document.documentElement)
  const x = (n) => w - ((data.length - 1 - n) / (SPEED_SAMPLES - 1)) * w
  const y = (v) => h - 2 * dpr - (v / max) * (h - 4 * dpr)
  const line = (idx, color, fill) => {
    ctx.beginPath()
    data.forEach((p, n) => (n ? ctx.lineTo(x(n), y(p[idx])) : ctx.moveTo(x(n), y(p[idx]))))
    ctx.strokeStyle = color
    ctx.lineWidth = 1.5 * dpr
    ctx.stroke()
    if (fill) {
      ctx.lineTo(x(data.length - 1), h)
      ctx.lineTo(x(0), h)
      ctx.closePath()
      ctx.globalAlpha = 0.18
      ctx.fillStyle = color
      ctx.fill()
      ctx.globalAlpha = 1
    }
  }
  line(1, css.getPropertyValue('--seed').trim(), false)
  line(0, css.getPropertyValue('--accent').trim(), true)
  c.title = 'Download speed, last 2 minutes (peak ' + fmtBytes(max) + '/s)'
}

async function refreshDiskSpace () {
  const free = await api.invoke('free-space')
  $('#sDisk').textContent = free != null ? fmtBytes(free) + ' free' : ''
}

function rowAction (id, act) {
  if (act === 'pause') api.invoke('pause', [id])
  else if (act === 'resume') api.invoke('resume', [id])
  else if (act === 'open') api.invoke('open-file', id).then((e) => e && toast(e, 'err'))
  else if (act === 'folder') api.invoke('open-folder', id)
  else if (act === 'files') openTorrentFilesFor(id)
}

function render () {
  const tbody = $('#rows')
  const list = visibleItems()
  const ids = new Set(list.map((i) => i.id))
  for (const [id, tr] of rowEls) {
    if (!state.byId.has(id)) { tr.remove(); rowEls.delete(id) } else if (!ids.has(id)) tr.remove()
  }
  let prev = null
  for (const i of list) {
    let tr = rowEls.get(i.id)
    const fresh = !tr
    if (fresh) { tr = buildRow(i); rowEls.set(i.id, tr) }
    if (fresh || !dirtyRows || dirtyRows.has(i.id)) {
      updateRow(tr, i)
      dirtyRows?.delete(i.id)
    }
    const expected = prev ? prev.nextSibling : tbody.firstChild
    if (expected !== tr) tbody.insertBefore(tr, expected)
    prev = tr
  }
  // Rows hidden by the filter stay dirty until they are shown again.
  if (!dirtyRows) dirtyRows = new Set(state.items.filter((x) => !ids.has(x.id)).map((x) => x.id))
  $('#empty').hidden = list.length > 0
  for (const id of [...state.selected]) if (!state.byId.has(id)) state.selected.delete(id)
  renderCounts()
  renderStatusBar()
  updateToolbar()
}

function renderCounts () {
  const c = { all: 0, active: 0, queued: 0, completed: 0, paused: 0, error: 0, seeding: 0, scheduled: 0 }
  const cats = {}
  for (const i of state.items) {
    c.all++
    if (ACTIVE.has(i.status)) c.active++
    if (i.status === 'queued') c.queued++
    if (i.status === 'completed' || i.status === 'seeding') c.completed++
    if (i.status === 'paused') c.paused++
    if (i.status === 'error') c.error++
    if (i.status === 'seeding') c.seeding++
    if (i.status === 'scheduled' || i.scheduled) c.scheduled++
    cats[i.category] = (cats[i.category] || 0) + 1
  }
  for (const a of $$('#sidebar a')) {
    const f = a.dataset.filter
    const n = f.startsWith('cat:') ? cats[f.slice(4)] || 0 : c[f]
    const b = a.querySelector('b')
    const t = n ? String(n) : ''
    if (b.textContent !== t) b.textContent = t
  }
}

function renderStatusBar () {
  const t = state.totals
  $('#sDown').textContent = fmtBytes(t.down || 0) + '/s'
  $('#sUp').textContent = fmtBytes(t.up || 0) + '/s'
  $('#sActive').textContent = t.active ? `${t.active} active` : 'No active downloads'
  const s = state.settings
  const alt = $('#altSpeed')
  alt.classList.toggle('on', !!s.altSpeedActive)
  const limit = s.altSpeedActive ? s.speedLimitAlt : s.speedLimit
  $('#altSpeedLabel').textContent = limit > 0 ? `Limit ${fmtBytes(limit)}/s` : 'No speed limit'
}

function updateToolbar () {
  const sel = selectedItems()
  for (const b of $$('[data-needs-sel]')) b.disabled = sel.length === 0
  if (sel.length) {
    $('[data-action="resume"]').disabled = !sel.some((i) => ['paused', 'error', 'scheduled', 'queued'].includes(i.status) || (i.type === 'torrent' && i.status === 'completed'))
    $('[data-action="pause"]').disabled = !sel.some((i) => ACTIVE.has(i.status) || ['queued', 'seeding', 'scheduled'].includes(i.status))
  }
}

const selectedItems = () => [...state.selected].map((id) => state.byId.get(id)).filter(Boolean)
const selectedIds = () => selectedItems().map((i) => i.id)

// ---------------- selection ----------------

function selectOnly (id) {
  state.selected = new Set([id])
  state.anchor = id
  afterSelectionChange()
}

function onRowMouseDown (e, id) {
  if (e.button === 2 && state.selected.has(id)) return
  if (e.shiftKey && state.anchor) {
    const list = visibleItems().map((i) => i.id)
    const a = list.indexOf(state.anchor)
    const b = list.indexOf(id)
    if (!e.ctrlKey) state.selected.clear()
    for (let k = Math.min(a, b); k <= Math.max(a, b); k++) state.selected.add(list[k])
  } else if (e.ctrlKey) {
    if (state.selected.has(id)) state.selected.delete(id)
    else state.selected.add(id)
    state.anchor = id
  } else {
    state.selected = new Set([id])
    state.anchor = id
  }
  afterSelectionChange()
}

function afterSelectionChange () {
  for (const [id, tr] of rowEls) tr.classList.toggle('sel', state.selected.has(id))
  updateToolbar()
  if (state.selected.size === 1) {
    state.detailsOpen = true
    refreshDetails(true)
  } else if (state.selected.size === 0) {
    $('#details').hidden = true
  }
}

function onRowDblClick (id) {
  const i = state.byId.get(id)
  if (!i) return
  if (i.status === 'completed' || i.status === 'seeding') api.invoke('open-file', id).then((err) => { if (err) toast(err, 'err') })
  else if (['paused', 'error', 'scheduled'].includes(i.status)) api.invoke('resume', [id])
  else if (i.status === 'awaiting-selection') openTorrentFilesFor(id)
}

// ---------------- details panel ----------------

let detailsTimer = null
async function refreshDetails (switched = false) {
  const id = state.selected.size === 1 ? [...state.selected][0] : null
  const panel = $('#details')
  if (!id || !state.detailsOpen) { panel.hidden = true; return }
  const d = await api.invoke('details', id)
  if (!d) { panel.hidden = true; return }
  panel.hidden = false
  const isTorrent = d.type === 'torrent'
  $('[data-tab="segments"]').hidden = d.type !== 'http' && d.type !== 'ftp'
  $('[data-tab="files"]').hidden = !isTorrent
  $('[data-tab="peers"]').hidden = !isTorrent
  if ($(`[data-tab="${state.detailTab}"]`).hidden) state.detailTab = 'general'
  $$('#detailTabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.detailTab))
  const body = $('#detailsBody')
  // Do not clobber inputs the user is editing.
  if (!switched && body.contains(document.activeElement) && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return
  if (!switched && state.detailTab === 'options' && body.dataset.id === id) return
  if (!switched && state.detailTab === 'files' && body.dataset.id === id && body.querySelector('.files-list') && body.dataset.filesDirty) return
  body.dataset.id = id
  const renderers = { general: detailGeneral, segments: detailSegments, files: detailFiles, peers: detailPeers, options: detailOptions }
  renderers[state.detailTab](body, d)
}

function detailGeneral (body, d) {
  const left = d.size > 0 ? d.size - d.downloaded : null
  const rows = [
    ['Status', STATUS_LABEL[d.status] + (d.error ? ' — ' + d.error : '')], ['Type', d.type === 'http' ? 'HTTP/HTTPS' : d.type === 'ftp' ? 'FTP/FTPS' : d.type === 'torrent' ? 'BitTorrent' : 'Video / audio (yt-dlp)'],
    ['Size', fmtBytes(d.size)], ['Downloaded', `${fmtBytes(d.downloaded)} (${Math.floor(progressOf(d) * 100)}%)`],
    ['Speed', fmtSpeed(d.speed) || '—'], ['Time left', fmtEta(d.eta) || '—'],
    ['Remaining', left != null ? fmtBytes(left) : '—'], ['Resume support', d.resumable ? 'Yes' : 'No']
  ]
  if (d.type === 'torrent') rows.push(['Uploaded', fmtBytes(d.uploaded)], ['Ratio', (d.ratio || 0).toFixed(2)], ['Peers', String(d.peers)], ['Upload speed', fmtSpeed(d.uploadSpeed) || '—'])
  rows.push(['Added', d.addedAt ? new Date(d.addedAt).toLocaleString() : '—'], ['Completed', d.completedAt ? new Date(d.completedAt).toLocaleString() : '—'])
  if (d.scan) rows.push(['Virus scan', { scanning: 'Scanning…', clean: 'No threats found', threat: d.scanDetail || 'Threat found', unavailable: 'Defender not available', failed: 'Scan failed' }[d.scan] || d.scan])
  if (d.autoRetries) rows.push(['Automatic retries', String(d.autoRetries)])
  if (d.extract) rows.push(['Extraction', d.extract === 'extracting' ? 'Extracting…' : (d.extractDetail || d.extract)])
  let html = '<dl class="kv">' + rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd title="${esc(v)}">${esc(v)}</dd>`).join('')
  html += `<dt>Save to</dt><dd class="wrap"><code class="path">${esc(d.path || d.dir || '—')}</code></dd>`
  html += `<dt>Address</dt><dd class="wrap"><code class="path">${esc(d.url)}</code></dd>`
  if (d.infoHash) html += `<dt>Info hash</dt><dd class="wrap"><code class="path">${esc(d.infoHash)}</code></dd>`
  if (d.referer) html += `<dt>Referrer</dt><dd class="wrap"><code class="path">${esc(d.referer)}</code></dd>`
  body.innerHTML = html + '</dl>'
}

function detailSegments (body, d) {
  const segs = d.segments || []
  body.innerHTML = `<canvas class="seg-canvas"></canvas>
    <table class="seg-table"><thead><tr><th>#</th><th>Range</th><th>Downloaded</th><th>State</th></tr></thead><tbody>
    ${segs.map((s, n) => {
      const len = s.end - s.start + 1
      const done = Math.min(len, s.pos - s.start)
      return `<tr><td>${n + 1}</td><td>${fmtBytes(s.start)} – ${fmtBytes(s.end + 1)}</td><td>${fmtBytes(done)} / ${fmtBytes(len)}</td><td>${s.pos > s.end ? 'Done' : s.active ? 'Receiving' : 'Waiting'}</td></tr>`
    }).join('') || '<tr><td colspan="4" class="muted">No segment information (finished, not started, or server without range support).</td></tr>'}
    </tbody></table>`
  const c = body.querySelector('canvas')
  const w = c.clientWidth * devicePixelRatio
  const h = c.clientHeight * devicePixelRatio
  c.width = w
  c.height = h
  const ctx = c.getContext('2d')
  const css = getComputedStyle(document.documentElement)
  const total = d.size > 0 ? d.size : 1
  if (d.status === 'completed') { ctx.fillStyle = css.getPropertyValue('--ok'); ctx.fillRect(0, 0, w, h); return }
  for (const s of segs) {
    const x = (s.start / total) * w
    const doneW = ((s.pos - s.start) / total) * w
    ctx.fillStyle = s.active ? css.getPropertyValue('--accent') : css.getPropertyValue('--muted')
    ctx.fillRect(x, 0, Math.max(0, doneW), h)
    ctx.fillStyle = css.getPropertyValue('--panel')
    ctx.fillRect(x, 0, 1 * devicePixelRatio, h)
  }
}

function detailFiles (body, d) {
  const files = d.files || []
  if (!files.length) { body.innerHTML = '<p class="muted">Waiting for torrent metadata…</p>'; return }
  delete body.dataset.filesDirty
  body.innerHTML = `<div class="row" style="margin-bottom:8px">
      <button class="btn small" data-f="all">Select all</button><button class="btn small" data-f="none">Select none</button>
      <div class="grow"></div><button class="btn small primary" data-f="apply">Apply selection</button></div>
    <div class="files-list">${files.map((f) => `<label><input type="checkbox" data-idx="${f.index}" ${f.selected ? 'checked' : ''}>
      <span title="${esc(f.path)}">${esc(f.path)}</span><small>${fmtBytes(f.downloaded)} / ${fmtBytes(f.length)}</small></label>`).join('')}</div>`
  body.querySelectorAll('input').forEach((cb) => cb.addEventListener('change', () => { body.dataset.filesDirty = '1' }))
  body.querySelector('[data-f="all"]').onclick = () => { body.querySelectorAll('input').forEach((x) => { x.checked = true }); body.dataset.filesDirty = '1' }
  body.querySelector('[data-f="none"]').onclick = () => { body.querySelectorAll('input').forEach((x) => { x.checked = false }); body.dataset.filesDirty = '1' }
  body.querySelector('[data-f="apply"]').onclick = async () => {
    const idx = [...body.querySelectorAll('input:checked')].map((x) => Number(x.dataset.idx))
    if (!idx.length) return toast('Select at least one file', 'err')
    await api.invoke('select-files', d.id, idx)
    delete body.dataset.filesDirty
    toast('File selection updated', 'ok')
  }
}

function detailPeers (body, d) {
  const peers = d.peerList || []
  body.innerHTML = `<table class="seg-table"><thead><tr><th>Address</th><th>Client</th><th>Type</th><th>Down</th><th>Up</th></tr></thead><tbody>
    ${peers.map((p) => `<tr><td>${esc(p.address)}</td><td>${esc(p.client)}</td><td>${esc(p.type)}</td><td>${fmtSpeed(p.down)}</td><td>${fmtSpeed(p.up)}</td></tr>`).join('') ||
    '<tr><td colspan="5" class="muted">No connected peers.</td></tr>'}</tbody></table>`
}

function detailOptions (body, d) {
  const kb = d.speedLimit ? Math.round(d.speedLimit / 1024) : 0
  body.innerHTML = `<div class="row">
      <label class="field"><span>Speed limit for this download (KB/s, 0 = none)</span><input type="number" min="0" id="optLimit" value="${kb}"></label>
      ${d.type === 'http' || d.type === 'ftp' ? `<label class="field"><span>Connections</span><input type="number" min="1" max="32" id="optConns" value="${d.connectionsSetting || 8}"></label>` : ''}
      ${d.type === 'torrent' ? `<label class="field"><span>Stop seeding at ratio (0 = never)</span><input type="number" min="0" step="0.1" id="optRatio" value="${state.settings.torrentRatioLimit}"></label>` : ''}
    </div>
    ${d.type !== 'torrent' ? `<label class="field"><span>Download address (use "Refresh" when a link has expired; progress is kept)</span>
      <div class="row"><input type="text" id="optUrl" value="${esc(d.url)}" style="flex:1"><button class="btn" id="optUrlBtn">Refresh link</button></div></label>` : ''}
    <button class="btn primary" id="optSave">Save options</button>`
  body.querySelector('#optSave').onclick = async () => {
    const patch = { speedLimit: Number($('#optLimit').value || 0) * 1024 }
    if ($('#optConns')) patch.connections = Number($('#optConns').value)
    if ($('#optRatio')) patch.ratioLimit = Number($('#optRatio').value)
    await api.invoke('item-options', d.id, patch)
    toast('Options saved', 'ok')
  }
  const urlBtn = body.querySelector('#optUrlBtn')
  if (urlBtn) {
    urlBtn.onclick = async () => {
      const ok = await api.invoke('refresh-url', d.id, $('#optUrl').value.trim())
      toast(ok ? 'Link updated. Resume the download to continue.' : 'That is not a valid http(s) link', ok ? 'ok' : 'err')
    }
  }
}

// ---------------- context menu ----------------

const ARCHIVE_RE = /\.(zip|7z|rar|tar|tgz|tbz2?|txz|tar\.(gz|bz2|xz|zst|lz4))$/i

function showContextMenu (x, y) {
  const sel = selectedItems()
  if (!sel.length) return
  const one = sel.length === 1 ? sel[0] : null
  const done = one && (one.status === 'completed' || one.status === 'seeding')
  const entries = [
    { label: 'Open', icon: 'file', disabled: !done, run: () => api.invoke('open-file', one.id).then((e) => e && toast(e, 'err')) },
    { label: 'Open folder', icon: 'folder', disabled: !one, run: () => api.invoke('open-folder', one.id) },
    ...(done && one.type !== 'torrent' && ARCHIVE_RE.test(one.filename || '') ? [{ label: 'Extract here', icon: 'unpack', run: () => api.invoke('extract', one.id).then((e) => e && toast(e, 'err')) }] : []),
    '-',
    { label: 'Resume', icon: 'play', run: () => api.invoke('resume', selectedIds()) },
    { label: 'Pause', icon: 'pause', run: () => api.invoke('pause', selectedIds()) },
    { label: 'Download again', icon: 'refresh', disabled: !one, run: () => api.invoke('redownload', one.id) },
    { label: 'Add to scheduler', icon: 'clock', run: () => api.invoke('schedule', selectedIds(), true) },
    { label: 'Remove from scheduler', icon: 'clock', run: () => api.invoke('schedule', selectedIds(), false) },
    '-',
    { label: 'Copy link', icon: 'link', run: () => api.invoke('copy', sel.map((i) => i.url).join('\r\n')) },
    { label: 'Choose torrent files…', icon: 'list', disabled: !(one && one.type === 'torrent'), run: () => openTorrentFilesFor(one.id) },
    { label: 'Properties', icon: 'gear', disabled: !one, run: () => { state.detailTab = 'options'; state.detailsOpen = true; refreshDetails(true) } },
    '-',
    { label: 'Move to top', icon: 'up', run: () => api.invoke('move', selectedIds(), 'top') },
    { label: 'Move to bottom', icon: 'down', run: () => api.invoke('move', selectedIds(), 'bottom') },
    '-',
    { label: 'Delete…', icon: 'trash', danger: true, run: () => confirmDelete() }
  ]
  openMenu(x, y, entries)
}

function openMenu (x, y, entries) {
  const m = $('#ctxMenu')
  m.innerHTML = ''
  for (const e of entries) {
    if (e === '-') { m.appendChild(document.createElement('hr')); continue }
    const b = document.createElement('button')
    b.innerHTML = icon(e.icon) + `<span>${esc(e.label)}</span>`
    b.disabled = !!e.disabled
    if (e.danger) b.className = 'danger'
    b.onclick = () => { closeMenu(); e.run() }
    m.appendChild(b)
  }
  m.hidden = false
  const r = m.getBoundingClientRect()
  m.style.left = Math.min(x, innerWidth - r.width - 8) + 'px'
  m.style.top = Math.min(y, innerHeight - r.height - 8) + 'px'
}
function closeMenu () { $('#ctxMenu').hidden = true }
document.addEventListener('mousedown', (e) => { if (!e.target.closest('#ctxMenu')) closeMenu() })
window.addEventListener('blur', closeMenu)

// ---------------- modals ----------------

function openModal (html, { wide = false, onClose } = {}) {
  const root = $('#modalRoot')
  const bd = document.createElement('div')
  bd.className = 'backdrop'
  bd.innerHTML = `<div class="modal ${wide ? 'wide' : ''}" role="dialog">${html}</div>`
  root.appendChild(bd)
  hydrateIcons(bd)
  const close = () => { bd.remove(); onClose?.() }
  bd.addEventListener('mousedown', (e) => { if (e.target === bd) close() })
  bd.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', close))
  bd.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close() } })
  setTimeout(() => bd.querySelector('[autofocus]')?.focus(), 30)
  return { el: bd, close }
}
const modalOpen = () => $('#modalRoot').children.length > 0

// ---- Add download ----

function openAddDialog (prefill = {}) {
  const s = state.settings
  const urls = (prefill.urls || []).join('\n')
  const { el, close } = openModal(`
    <header><h3>Add download</h3><button class="icon-btn" data-close><i data-icon="x"></i></button></header>
    <div class="body">
      <label class="field"><span>Links (one per line; magnet links and batch patterns like file[001-050].jpg work too)</span>
        <textarea id="aUrls" autofocus spellcheck="false" placeholder="https://example.com/file.zip">${esc(urls)}</textarea></label>
      ${prefill.torrentPath ? `<div class="probe">${icon('cat-Torrents')} <span>Torrent file: <b>${esc(prefill.torrentPath)}</b></span></div>` : ''}
      <div class="probe" id="aProbe"><span class="muted">Paste a link to see the file name and size.</span></div>
      <div class="row">
        <label class="field"><span>Save to</span><div class="row"><input type="text" id="aDir" placeholder="Automatic (by category): ${esc(s.downloadDir)}" style="flex:1"><button class="btn" id="aBrowse">Browse…</button></div></label>
      </div>
      <div class="row">
        <label class="field"><span>File name (optional)</span><input type="text" id="aName" value="${esc(prefill.filename || '')}"></label>
        <label class="field" style="flex:0 0 120px"><span>Connections</span><input type="number" id="aConns" min="1" max="32" value="${s.connections}"></label>
      </div>
      <div id="aMediaBox" hidden>
        <div class="row">
          <label class="field"><span>Video quality (yt-dlp)</span><select id="aQuality">
            ${['best', '2160', '1440', '1080', '720', '480', '360', 'audio'].map((q) => `<option value="${q}" ${q === s.mediaQuality ? 'selected' : ''}>${q === 'best' ? 'Best available' : q === 'audio' ? 'Audio only (MP3)' : q + 'p'}</option>`).join('')}
          </select></label>
          <div class="field"><span>&nbsp;</span><label class="check"><input type="checkbox" id="aPlaylist"> Whole playlist</label></div>
          <div class="field"><span>&nbsp;</span><label class="check"><input type="checkbox" id="aSubs"> Subtitles</label></div>
        </div>
      </div>
      <label class="check"><input type="checkbox" id="aOpen"> Open the file when it finishes</label>
      <label class="check"><input type="checkbox" id="aMedia"> Use the video downloader (for YouTube and other video sites)</label>
      <details class="adv"><summary>Advanced: checksum, referrer, cookies, login</summary>
        <div class="row">
          <label class="field" style="flex:0 0 110px"><span>Checksum</span><select id="aAlgo"><option value="sha256">SHA-256</option><option value="sha1">SHA-1</option><option value="md5">MD5</option><option value="sha512">SHA-512</option></select></label>
          <label class="field"><span>Expected hash (verified when finished)</span><input type="text" id="aHash" spellcheck="false"></label>
        </div>
        <label class="field"><span>Referrer</span><input type="text" id="aRef" value="${esc(prefill.referer || '')}"></label>
        <label class="field"><span>Cookies</span><input type="text" id="aCookies" value="${esc(prefill.cookies || '')}"></label>
        <div class="row">
          <label class="field"><span>User name</span><input type="text" id="aUser" autocomplete="off"></label>
          <label class="field"><span>Password</span><input type="password" id="aPass" autocomplete="off"></label>
        </div>
        <label class="field" style="max-width:240px"><span>Speed limit (KB/s, 0 = none)</span><input type="number" id="aLimit" min="0" value="0"></label>
      </details>
    </div>
    <footer>
      <button class="btn" id="aTorrent">${icon('magnet')} Open .torrent…</button>
      <div class="grow"></div>
      <button class="btn" id="aLater" title="Add paused">Add paused</button>
      <button class="btn" id="aSched">Schedule</button>
      <button class="btn primary" id="aStart">Download now</button>
    </footer>`)

  let torrentPath = prefill.torrentPath || null
  const urlsEl = $('#aUrls', el)
  const mediaCb = $('#aMedia', el)
  const MEDIA = /(^|\.)(youtube\.com|youtu\.be|vimeo\.com|dailymotion\.com|twitch\.tv|x\.com|twitter\.com|tiktok\.com|instagram\.com|facebook\.com|soundcloud\.com|reddit\.com|bilibili\.com|bandcamp\.com|rumble\.com|streamable\.com)$/i
  if (prefill.media) mediaCb.checked = true
  const syncMedia = () => { $('#aMediaBox', el).hidden = !mediaCb.checked }
  mediaCb.onchange = syncMedia

  let probeTimer = null
  let probeSeq = 0
  const doProbe = () => {
    clearTimeout(probeTimer)
    probeTimer = setTimeout(async () => {
      const lines = urlsEl.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
      const box = $('#aProbe', el)
      box.classList.remove('err')
      if (!lines.length) { box.innerHTML = '<span class="muted">Paste a link to see the file name and size.</span>'; return }
      if (lines.length > 1 || /\[\d+-\d+\]/.test(lines[0])) { box.innerHTML = `<span>${lines.length} links will be added.</span>`; return }
      const u = lines[0]
      if (/^ftps?:/i.test(u)) { box.innerHTML = `${icon('file')}<span>FTP link — ${esc(decodeURIComponent(u.split('/').pop() || 'file'))}. Put the login under Advanced if the server needs one.</span>`; return }
      if (/^magnet:/i.test(u)) { box.innerHTML = `${icon('cat-Torrents')}<span>Magnet link — files can be chosen once metadata arrives.</span>`; return }
      let host = ''
      try { host = new URL(u).hostname } catch { box.classList.add('err'); box.textContent = 'This does not look like a valid link.'; return }
      if (MEDIA.test(host)) {
        mediaCb.checked = true
        syncMedia()
        box.innerHTML = `${icon('video')}<span>Video site detected — it will be downloaded with yt-dlp.</span>`
        return
      }
      const seq = ++probeSeq
      box.innerHTML = '<span class="muted">Checking link…</span>'
      const r = await api.invoke('probe', u)
      if (seq !== probeSeq) return
      if (!r) { box.textContent = ''; return }
      if (r.error) { box.classList.add('err'); box.textContent = 'Could not check the link: ' + r.error; return }
      box.innerHTML = `${icon('file')}<span><b>${esc(r.filename || 'Unknown name')}</b> · ${r.size > 0 ? fmtBytes(r.size) : 'size unknown'} · ${r.resumable ? 'resume supported' : 'no resume support'}</span>`
      if (!$('#aName', el).value && r.filename) $('#aName', el).placeholder = r.filename
    }, 350)
  }
  urlsEl.addEventListener('input', doProbe)
  if (urls) doProbe()
  syncMedia()

  $('#aBrowse', el).onclick = async () => {
    const d = await api.invoke('choose-folder', $('#aDir', el).value || s.downloadDir)
    if (d) $('#aDir', el).value = d
  }
  $('#aTorrent', el).onclick = async () => {
    const files = await api.invoke('choose-file', [{ name: 'Torrent files', extensions: ['torrent'] }])
    if (!files.length) return
    close()
    for (const f of files) await submit({ torrentPath: f, start: 'now' })
  }

  const submit = async (extra) => {
    const opts = {
      urls: extra.torrentPath ? [] : urlsEl.value,
      torrentPath: extra.torrentPath || null,
      dir: $('#aDir', el).value.trim() || null,
      filename: $('#aName', el).value.trim() || null,
      // Only an explicit change overrides site rules and the global setting.
      connections: Number($('#aConns', el).value) !== s.connections ? Number($('#aConns', el).value) || null : null,
      openWhenDone: $('#aOpen', el).checked,
      referer: $('#aRef', el).value.trim() || null,
      cookies: $('#aCookies', el).value.trim() || null,
      speedLimit: Number($('#aLimit', el).value || 0) * 1024,
      start: extra.start,
      title: prefill.title || null,
      cookieJar: prefill.cookieJar || null
    }
    const hash = $('#aHash', el).value.trim()
    if (hash) opts.checksum = { algo: $('#aAlgo', el).value, value: hash }
    const user = $('#aUser', el).value
    if (user) opts.auth = { user, pass: $('#aPass', el).value }
    if (mediaCb.checked) opts.media = { quality: $('#aQuality', el).value, playlist: $('#aPlaylist', el).checked, subtitles: $('#aSubs', el).checked }
    else opts.forceHttp = true
    if (prefill.userAgent) opts.headers = { 'User-Agent': prefill.userAgent }
    let r = await api.invoke('add', opts)
    if (r.duplicates.length && !r.added.length) {
      if (confirm(`${r.duplicates.length === 1 ? 'This link is' : 'These links are'} already in the list:\n\n${r.duplicates.map((d) => d.filename || d.url).join('\n')}\n\nAdd again anyway?`)) {
        r = await api.invoke('add', { ...opts, allowDuplicate: true })
      } else return false
    }
    if (!r.added.length) { toast('Nothing was added. Check the links.', 'err'); return false }
    toast(r.added.length === 1 ? 'Download added' : `${r.added.length} downloads added`, 'ok')
    return true
  }

  const go = (start) => async () => {
    if (!urlsEl.value.trim() && !torrentPath) { urlsEl.focus(); return }
    if (await submit({ start, torrentPath })) close()
  }
  $('#aStart', el).onclick = go('now')
  $('#aLater', el).onclick = go('paused')
  $('#aSched', el).onclick = go('schedule')
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.ctrlKey) go('now')() })
}

// ---- Torrent file selection ----

let selectDialogFor = new Set()
function openSelectFiles ({ id, name, files, size }) {
  if (selectDialogFor.has(id)) return
  selectDialogFor.add(id)
  const { el, close } = openModal(`
    <header><h3>Choose files to download</h3><button class="icon-btn" data-close><i data-icon="x"></i></button></header>
    <div class="body">
      <p class="hint"><b>${esc(name)}</b> · ${files.length} files · ${fmtBytes(size)}</p>
      <div class="row" style="margin-bottom:8px">
        <button class="btn small" id="sAll">Select all</button><button class="btn small" id="sNone">Select none</button>
        <div class="grow"></div><span class="muted" id="sSum"></span>
      </div>
      <div class="sel-files">${files.map((f) => `<label><input type="checkbox" data-idx="${f.index}" data-len="${f.length}" ${f.selected !== false ? 'checked' : ''}>
        <span title="${esc(f.path)}">${esc(f.path)}</span><small>${fmtBytes(f.length)}</small></label>`).join('')}</div>
    </div>
    <footer><div class="grow"></div><button class="btn" data-close>Later</button><button class="btn primary" id="sOk" autofocus>Download</button></footer>`,
  { wide: true, onClose: () => selectDialogFor.delete(id) })
  const boxes = $$('input[type=checkbox]', el)
  const sum = () => {
    const sel = boxes.filter((b) => b.checked)
    $('#sSum', el).textContent = `${sel.length} selected · ${fmtBytes(sel.reduce((s, b) => s + Number(b.dataset.len), 0))}`
  }
  boxes.forEach((b) => b.addEventListener('change', sum))
  $('#sAll', el).onclick = () => { boxes.forEach((b) => { b.checked = true }); sum() }
  $('#sNone', el).onclick = () => { boxes.forEach((b) => { b.checked = false }); sum() }
  sum()
  $('#sOk', el).onclick = async () => {
    const idx = boxes.filter((b) => b.checked).map((b) => Number(b.dataset.idx))
    if (!idx.length) return toast('Select at least one file', 'err')
    await api.invoke('select-files', id, idx)
    close()
  }
}

async function openTorrentFilesFor (id) {
  const d = await api.invoke('details', id)
  if (!d || !d.files || !d.files.length) return toast('Torrent metadata is not available yet', 'err')
  openSelectFiles({ id, name: d.filename, files: d.files, size: d.totalSize })
}

function setupRulesPane (pane, s) {
  s.siteRules = (s.siteRules || []).map((r) => ({ ...r }))
  const body = $('#ruleRows', pane)
  const draw = () => {
    body.innerHTML = s.siteRules.map((r, n) => `<tr data-n="${n}">
      <td><input type="text" data-f="host" value="${esc(r.host || '')}" placeholder="example.com"></td>
      <td><input type="number" min="1" max="32" data-f="connections" value="${r.connections || ''}"></td>
      <td><input type="number" min="0" data-f="speedLimit" value="${r.speedLimit ? Math.round(r.speedLimit / 1024) : ''}"></td>
      <td><div class="row"><input type="text" data-f="dir" value="${esc(r.dir || '')}" style="flex:1"><button class="btn small" data-browse-rule="${n}">…</button></div></td>
      <td><button class="icon-btn" data-del="${n}" title="Remove rule">${icon('trash')}</button></td></tr>`).join('') ||
      '<tr><td colspan="5" class="muted" style="padding:8px 6px">No rules yet.</td></tr>'
    body.querySelectorAll('input').forEach((inp) => inp.addEventListener('change', () => {
      const r = s.siteRules[Number(inp.closest('tr').dataset.n)]
      const f = inp.dataset.f
      if (f === 'connections') r.connections = Number(inp.value) || null
      else if (f === 'speedLimit') r.speedLimit = Number(inp.value) * 1024 || 0
      else r[f] = inp.value.trim()
    }))
    body.querySelectorAll('[data-del]').forEach((b) => { b.onclick = () => { s.siteRules.splice(Number(b.dataset.del), 1); draw() } })
    body.querySelectorAll('[data-browse-rule]').forEach((b) => {
      b.onclick = async () => {
        const r = s.siteRules[Number(b.dataset.browseRule)]
        const dir = await api.invoke('choose-folder', r.dir)
        if (dir) { r.dir = dir; draw() }
      }
    })
  }
  $('#ruleAdd', pane).onclick = () => { s.siteRules.push({ host: '', connections: null, speedLimit: 0, dir: '' }); draw(); body.querySelector('tr:last-child input')?.focus() }
  draw()
}

// ---- Welcome (first run) ----

function openWelcome () {
  const { el, close } = openModal(`
    <div class="body welcome">
      <svg viewBox="0 0 24 24" class="logo-big"><rect x="2" y="2" width="20" height="20" rx="6" fill="var(--accent)"/><path d="M12 6v8m0 0-3.5-3.5M12 14l3.5-3.5M7.5 17.5h9" stroke="#fff" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
      <h2>Welcome to Open Source Download Manager</h2>
      <p>Three optional steps to get the most out of it. You can change all of this later in Settings.</p>
      <div class="steps">
        <div class="step">${icon('folder')}<div><b>Download folder</b><small id="wDir">${esc(state.settings.downloadDir)}</small></div><button class="btn small" id="wDirBtn">Change…</button></div>
        <div class="step">${icon('link')}<div><b>Browser extension</b><small>Send downloads and videos from Chrome or Edge to this app.</small></div><button class="btn small" id="wExt">Set up…</button></div>
        <div class="step">${icon('video')}<div><b>Video sites</b><small>Install yt-dlp and ffmpeg (about 100 MB) to download from YouTube and 1000+ sites in the best quality.</small></div><button class="btn small" id="wMedia">Install</button></div>
      </div>
    </div>
    <footer><div class="grow"></div><button class="btn primary" id="wDone" autofocus>Get started</button></footer>`, { onClose: () => api.invoke('settings', { welcomeDone: true }) })
  $('#wDirBtn', el).onclick = async () => {
    const dir = await api.invoke('choose-folder', state.settings.downloadDir)
    if (dir) { state.settings = await api.invoke('settings', { downloadDir: dir }); $('#wDir', el).textContent = dir; refreshDiskSpace() }
  }
  $('#wExt', el).onclick = () => { close(); openSettings('browser') }
  $('#wMedia', el).onclick = async () => {
    const b = $('#wMedia', el)
    b.disabled = true
    b.textContent = 'Installing…'
    try {
      await api.invoke('media-install')
      b.textContent = 'Installing ffmpeg…'
      await api.invoke('media-install-ffmpeg')
      b.textContent = 'Installed'
    } catch (e) { b.textContent = 'Failed'; toast('Could not install: ' + e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'err') }
  }
  $('#wDone', el).onclick = close
}

// ---- Statistics ----

/** Bar with rounded top corners, anchored to the baseline. */
function barPath (x, y, w, h, r = 4) {
  if (h <= 0) return ''
  r = Math.min(r, w / 2, h)
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`
}

function niceMax (v) {
  if (v <= 0) return 1
  const units = [1, 1024, 1024 ** 2, 1024 ** 3, 1024 ** 4]
  const u = units.filter((x) => v >= x).pop()
  const n = v / u
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : n <= 10 ? 10 : n <= 20 ? 20 : n <= 50 ? 50 : n <= 100 ? 100 : n <= 200 ? 200 : n <= 500 ? 500 : 1000
  return step * u
}

function dailyChart (days) {
  const W = 720
  const H = 190
  const padL = 56
  const padB = 24
  const padT = 8
  const plotW = W - padL - 8
  const plotH = H - padT - padB
  const max = niceMax(Math.max(...days.map((d) => d.bytes)))
  const slot = plotW / days.length
  const bw = Math.max(4, slot - 2) // 2px gap between bars
  const y = (v) => padT + plotH - (v / max) * plotH
  const ticks = [0, max / 2, max]
  const label = (k) => new Date(k + 'T12:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  let svg = `<svg viewBox="0 0 ${W} ${H}" class="st-chart" role="img" aria-label="Data downloaded per day, last 30 days">`
  for (const t of ticks) {
    svg += `<line x1="${padL}" x2="${W - 8}" y1="${y(t)}" y2="${y(t)}" class="st-grid${t === 0 ? ' base' : ''}"/>`
    svg += `<text x="${padL - 8}" y="${y(t) + 4}" text-anchor="end" class="st-axis">${t === 0 ? '0' : fmtBytes(t)}</text>`
  }
  days.forEach((d, n) => {
    const x = padL + n * slot + (slot - bw) / 2
    const h = d.bytes > 0 ? Math.max(2, plotH - (y(d.bytes) - padT)) : 0
    svg += `<g class="st-col" data-n="${n}"><rect x="${padL + n * slot}" y="${padT}" width="${slot}" height="${plotH}" class="st-hit"/>`
    if (h) svg += `<path d="${barPath(x, padT + plotH - h, bw, h)}" class="st-bar"/>`
    svg += '</g>'
    if (n % 7 === 1 || n === days.length - 1) svg += `<text x="${padL + n * slot + slot / 2}" y="${H - 6}" text-anchor="middle" class="st-axis">${n === days.length - 1 ? 'Today' : label(d.date)}</text>`
  })
  return svg + '</svg>'
}

function rankList (rows, iconFor) {
  if (!rows.length) return '<p class="muted">Nothing yet.</p>'
  const max = Math.max(...rows.map((r) => r.bytes), 1)
  return `<div class="st-rank">${rows.map((r) => `<div class="st-rank-row" title="${esc(r.name)}: ${fmtBytes(r.bytes)} in ${r.files} file${r.files === 1 ? '' : 's'}">
    ${iconFor ? icon(iconFor(r.name)) : ''}<span class="st-name">${esc(r.name)}</span>
    <span class="st-track"><span class="st-fill" style="width:${Math.max(1.5, (r.bytes / max) * 100).toFixed(1)}%"></span></span>
    <span class="st-val">${fmtBytes(r.bytes)}</span></div>`).join('')}</div>`
}

async function openStats () {
  let s = await api.invoke('stats')
  const { el, close } = openModal('<div id="stBody"></div>', { wide: true })
  const draw = () => {
    const since = new Date(s.since).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })
    const tiles = [
      ['Today', fmtBytes(s.todayBytes)],
      ['Last 7 days', fmtBytes(s.weekBytes)],
      ['This month', fmtBytes(s.monthBytes)],
      ['All time', fmtBytes(s.totalBytes)],
      ['Files', s.totalFiles.toLocaleString()],
      ['Average speed', s.avgSpeed ? fmtBytes(s.avgSpeed) + '/s' : '—'],
      ['Fastest', s.peakSpeed ? fmtBytes(s.peakSpeed) + '/s' : '—']
    ]
    $('#stBody', el).innerHTML = `
      <header><h3>Statistics</h3><span class="muted st-since">since ${esc(since)}</span><button class="icon-btn" data-close-st><i data-icon="x"></i></button></header>
      <div class="body st">
        <div class="st-tiles">${tiles.map(([k, v]) => `<div class="st-tile"><small>${k}</small><b>${v}</b></div>`).join('')}</div>
        <section><h4>Downloaded per day</h4><div class="st-chart-wrap">${dailyChart(s.days)}<div class="st-tip" hidden></div></div></section>
        <div class="st-cols">
          <section><h4>Top sites</h4>${rankList(s.hosts)}</section>
          <section><h4>By file type</h4>${rankList(s.types, (n) => 'cat-' + n)}</section>
        </div>
        ${s.totalUp ? `<p class="hint">Uploaded to other BitTorrent users: <b>${fmtBytes(s.totalUp)}</b></p>` : ''}
      </div>
      <footer><button class="btn" id="stReset">Reset statistics</button><div class="grow"></div><button class="btn primary" data-close-st>Close</button></footer>`
    hydrateIcons(el)
    $$('[data-close-st]', el).forEach((b) => { b.onclick = close })
    $('#stReset', el).onclick = async () => {
      if (!confirm('Reset all statistics? Your downloads are not affected.')) return
      s = await api.invoke('stats-reset')
      draw()
    }
    const wrap = $('.st-chart-wrap', el)
    const tip = $('.st-tip', el)
    wrap.addEventListener('mousemove', (e) => {
      const col = e.target.closest('.st-col')
      $$('.st-col.hover', wrap).forEach((c) => c !== col && c.classList.remove('hover'))
      if (!col) { tip.hidden = true; return }
      col.classList.add('hover')
      const d = s.days[Number(col.dataset.n)]
      const date = new Date(d.date + 'T12:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
      tip.innerHTML = `<b>${date}</b><span>${fmtBytes(d.bytes)} downloaded</span><span>${d.files} file${d.files === 1 ? '' : 's'} finished</span>`
      tip.hidden = false
      const r = wrap.getBoundingClientRect()
      const x = e.clientX - r.left
      tip.style.left = Math.min(Math.max(x - tip.offsetWidth / 2, 0), r.width - tip.offsetWidth) + 'px'
      tip.style.top = '-6px'
    })
    wrap.addEventListener('mouseleave', () => { tip.hidden = true; $$('.st-col.hover', wrap).forEach((c) => c.classList.remove('hover')) })
  }
  draw()
}

// ---- Link picker ----

const GRAB_TYPES = ['Video', 'Music', 'Documents', 'Compressed', 'Programs', 'Images', 'Torrents', 'Other', 'Pages']

function openGrabber (data) {
  const links = data.links || []
  const counts = {}
  for (const l of links) counts[l.category] = (counts[l.category] || 0) + 1
  // Files start selected; plain web pages only when that is all there is.
  const onlyPages = links.every((l) => l.category === 'Pages')
  const picked = new Set(links.filter((l) => onlyPages || l.category !== 'Pages').map((l) => l.url))
  const types = new Set(GRAB_TYPES.filter((t) => counts[t] && (onlyPages || t !== 'Pages')))
  let filter = ''
  const { el, close } = openModal(`
    <header><h3>Pick links to download</h3><button class="icon-btn" data-close><i data-icon="x"></i></button></header>
    <div class="body grab">
      ${data.title || data.referer ? `<p class="grab-src"><b>${esc(data.title || '')}</b> <span class="muted">${esc(data.referer || '')}</span></p>` : ''}
      <div class="chips" id="gTypes">${GRAB_TYPES.filter((t) => counts[t]).map((t) => `<button class="chip" data-type="${t}">${icon('cat-' + t)}${t === 'Pages' ? 'Web pages' : t}<b>${counts[t]}</b></button>`).join('')}</div>
      <div class="row grab-tools">
        <input type="search" id="gFilter" placeholder="Filter by name or address, e.g. .pdf or 1080p" spellcheck="false" autofocus>
        <button class="btn small" id="gAll">Select shown</button>
        <button class="btn small" id="gNone">Clear shown</button>
      </div>
      <div class="grab-list" id="gList"></div>
    </div>
    <footer>
      <div class="row grab-dir"><input type="text" id="gDir" placeholder="Save to: automatic folder by file type"><button class="btn small" id="gBrowse" title="Choose folder">${icon('folder')}</button></div>
      <div class="grow"></div>
      <button class="btn" id="gLater">Add paused</button>
      <button class="btn primary" id="gGo">Download</button>
    </footer>`, { wide: true })
  const list = $('#gList', el)
  const visible = () => links.filter((l) => types.has(l.category) && (!filter || (l.name + ' ' + l.url + ' ' + l.text).toLowerCase().includes(filter)))
  const update = () => {
    const n = picked.size
    $('#gGo', el).textContent = n ? `Download ${n} file${n === 1 ? '' : 's'}` : 'Download'
    $('#gGo', el).disabled = !n
    $('#gLater', el).disabled = !n
  }
  const draw = () => {
    $$('#gTypes .chip', el).forEach((c) => c.classList.toggle('on', types.has(c.dataset.type)))
    const rows = visible()
    if (!rows.length) {
      list.innerHTML = '<p class="muted grab-empty">Nothing matches. Turn on more types above or change the filter.</p>'
      update()
      return
    }
    list.innerHTML = rows.slice(0, 2000).map((l) => `<label class="grab-row" title="${esc(l.url)}">
      <input type="checkbox" data-url="${esc(l.url)}" ${picked.has(l.url) ? 'checked' : ''}>${icon('cat-' + l.category)}
      <span class="gname">${esc(l.name)}</span>${l.text && l.text !== l.name ? `<span class="gtext">${esc(l.text)}</span>` : ''}
      <span class="ghost">${esc(l.host)}</span></label>`).join('') +
      (rows.length > 2000 ? `<p class="muted grab-empty">Showing 2,000 of ${rows.length}. Use the filter to narrow it down.</p>` : '')
    update()
  }
  list.addEventListener('change', (e) => {
    const cb = e.target
    if (!cb.dataset.url) return
    if (cb.checked) picked.add(cb.dataset.url)
    else picked.delete(cb.dataset.url)
    update()
  })
  $('#gTypes', el).addEventListener('click', (e) => {
    const c = e.target.closest('.chip')
    if (!c) return
    if (types.has(c.dataset.type)) types.delete(c.dataset.type)
    else types.add(c.dataset.type)
    draw()
  })
  $('#gFilter', el).addEventListener('input', (e) => { filter = e.target.value.trim().toLowerCase(); draw() })
  $('#gAll', el).onclick = () => { for (const l of visible()) picked.add(l.url); draw() }
  $('#gNone', el).onclick = () => { for (const l of visible()) picked.delete(l.url); draw() }
  $('#gBrowse', el).onclick = async () => {
    const d = await api.invoke('choose-folder', $('#gDir', el).value || state.settings.downloadDir)
    if (d) $('#gDir', el).value = d
  }
  const go = (start) => async () => {
    const urls = links.filter((l) => picked.has(l.url)).map((l) => l.url)
    const r = await api.invoke('grab-add', { urls, referer: data.referer, cookieJar: data.cookieJar, userAgent: data.userAgent, dir: $('#gDir', el).value.trim() || null, start })
    if (!r.added.length) { toast('Those links are already in the list', 'err'); return }
    toast(`${r.added.length} download${r.added.length === 1 ? '' : 's'} added${r.duplicates.length ? ` (${r.duplicates.length} already in the list)` : ''}`, 'ok')
    close()
  }
  $('#gGo', el).onclick = go('now')
  $('#gLater', el).onclick = go('paused')
  draw()
}

function openGrabPrompt () {
  const { el, close } = openModal(`
    <header><h3>Pick links from a web page</h3><button class="icon-btn" data-close><i data-icon="x"></i></button></header>
    <div class="body">
      <label class="field"><span>Web page address</span><input type="text" id="gpUrl" autofocus spellcheck="false" placeholder="https://example.com/downloads/"></label>
      <p class="hint">Lists every file linked from the page so you can choose what to download. For pages that need you to be signed in, use “Pick links” in the browser extension instead.</p>
      <div class="probe" id="gpMsg" hidden></div>
    </div>
    <footer><div class="grow"></div><button class="btn" data-close>Cancel</button><button class="btn primary" id="gpGo">Find links</button></footer>`)
  const input = $('#gpUrl', el)
  const go = async () => {
    const url = input.value.trim()
    if (!/^https?:\/\//i.test(url)) { input.focus(); return }
    const btn = $('#gpGo', el)
    btn.disabled = true
    btn.textContent = 'Loading…'
    try {
      const r = await api.invoke('grab-page', url)
      if (!r.links.length) throw new Error('No links found on that page.')
      close()
      openGrabber({ links: r.links, referer: r.url, title: r.title })
    } catch (e) {
      const m = $('#gpMsg', el)
      m.hidden = false
      m.textContent = e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
      btn.disabled = false
      btn.textContent = 'Find links'
    }
  }
  $('#gpGo', el).onclick = go
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go() })
}

// ---- Delete ----

function confirmDelete () {
  const ids = selectedIds()
  if (!ids.length) return
  const doDelete = (files) => api.invoke('remove', ids, files).then(() => { state.selected.clear(); afterSelectionChange() })
  if (!state.settings.confirmDelete) return doDelete(false)
  const names = selectedItems().slice(0, 5).map((i) => `<li>${esc(i.filename)}</li>`).join('')
  const { el, close } = openModal(`
    <header><h3>Delete ${ids.length === 1 ? 'download' : ids.length + ' downloads'}?</h3></header>
    <div class="body"><ul style="margin:0 0 10px;padding-left:18px">${names}${ids.length > 5 ? `<li class="muted">and ${ids.length - 5} more</li>` : ''}</ul>
      <label class="check"><input type="checkbox" id="dFiles"> Also delete downloaded files (they go to the Recycle Bin)</label></div>
    <footer><div class="grow"></div><button class="btn" data-close>Cancel</button><button class="btn danger" id="dOk" autofocus>Delete</button></footer>`)
  $('#dOk', el).onclick = () => { doDelete($('#dFiles', el).checked); close() }
}

// ---- Settings ----

function openSettings (tab = 'general') {
  const s = JSON.parse(JSON.stringify(state.settings))
  const kb = (v) => Math.round((v || 0) / 1024)
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const panes = {
    general: `<h4>General</h4>
      <label class="field"><span>Theme</span><select data-k="theme"><option value="system">Same as Windows</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
      <label class="check"><input type="checkbox" data-k="startWithWindows"> Start Open Source Download Manager when Windows starts</label>
      <label class="check"><input type="checkbox" data-k="startMinimized"> Start minimized to the tray</label>
      <label class="check"><input type="checkbox" data-k="closeToTray"> Closing the window keeps the app running in the tray</label>
      <label class="check"><input type="checkbox" data-k="notifications"> Show notifications</label>
      <label class="check"><input type="checkbox" data-k="clipboardMonitor"> Watch the clipboard for download links</label>
      <label class="check"><input type="checkbox" data-k="preventSleep"> Keep the PC awake while downloading</label>
      <label class="check"><input type="checkbox" data-k="confirmDelete"> Ask before deleting downloads</label>
      <label class="field" style="margin-top:10px"><span>List density</span><select data-k="density"><option value="comfortable">Comfortable</option><option value="compact">Compact (more rows on screen)</option></select></label>`,
    downloads: `<h4>Downloads</h4>
      <label class="field"><span>Default download folder</span><div class="row"><input type="text" data-k="downloadDir" style="flex:1"><button class="btn" data-browse="downloadDir">Browse…</button></div></label>
      <label class="check"><input type="checkbox" data-k="useCategoryFolders"> Sort into sub-folders by category (Video, Music, Programs…)</label>
      <div class="row">
        <label class="field"><span>Downloads at the same time</span><input type="number" min="1" max="20" data-k="maxConcurrent"></label>
        <label class="field"><span>Connections per download</span><input type="number" min="1" max="32" data-k="connections"></label>
      </div>
      <label class="field"><span>When a file with the same name exists</span><select data-k="onConflict"><option value="rename">Add a number to the new file</option><option value="overwrite">Overwrite it</option></select></label>
      <label class="check"><input type="checkbox" data-k="autoStart"> Start new downloads right away</label>
      <label class="check"><input type="checkbox" data-k="resumeOnStartup"> Resume unfinished downloads when the app starts</label>
      <label class="field"><span>When all downloads finish (one time)</span><select data-k="afterQueue"><option value="none">Do nothing</option><option value="quit">Quit the app</option><option value="sleep">Sleep</option><option value="hibernate">Hibernate</option><option value="shutdown">Shut down</option></select></label>
      <label class="check"><input type="checkbox" data-k="autoExtract"> Extract archives (zip, 7z, rar, tar) when they finish downloading</label>
      <label class="check" style="margin-left:26px"><input type="checkbox" data-k="extractDeleteArchive"> Then delete the archive</label>
      <label class="check"><input type="checkbox" data-k="autoRetry"> Retry failed downloads automatically (and as soon as the network comes back)</label>
      <div class="row">
        <label class="field"><span>Wait between retries (minutes)</span><input type="number" min="1" max="120" data-k="autoRetryMinutes"></label>
        <label class="field"><span>Give up after (attempts)</span><input type="number" min="1" max="50" data-k="autoRetryMax"></label>
      </div>`,
    security: `<h4>Safety</h4>
      <label class="check"><input type="checkbox" data-k="defenderScan"> Scan finished downloads with Microsoft Defender</label>
      <p class="hint">Defender deals with anything it finds (quarantine) and the app tells you. Scanning big files takes a little while after they finish.</p>
      <label class="check"><input type="checkbox" data-k="allowInsecure"> Accept invalid HTTPS certificates (not recommended)</label>`,
    sites: `<h4>Site rules</h4>
      <p class="hint">Defaults for downloads from a website and its subdomains. Leave a field empty to use the normal setting. Useful for servers that limit connections, or to send one site's files to their own folder.</p>
      <table class="rules"><thead><tr><th>Website (e.g. example.com)</th><th style="width:90px">Connections</th><th style="width:110px">Limit (KB/s)</th><th>Folder</th><th></th></tr></thead><tbody id="ruleRows"></tbody></table>
      <button class="btn small" id="ruleAdd">Add rule</button>`,
    connection: `<h4>Connection</h4>
      <div class="row">
        <label class="field"><span>Speed limit (KB/s, 0 = none)</span><input type="number" min="0" data-k="speedLimit" data-kb></label>
        <label class="field"><span>Alternative limit (KB/s, turtle button)</span><input type="number" min="0" data-k="speedLimitAlt" data-kb></label>
      </div>
      <div class="row">
        <label class="field"><span>Retries per connection</span><input type="number" min="0" max="100" data-k="maxRetries"></label>
        <label class="field"><span>Timeout (seconds)</span><input type="number" min="5" max="300" data-k="timeoutSec"></label>
      </div>
      <label class="check"><input type="checkbox" data-k="proxyEnabled"> Use an HTTP proxy</label>
      <label class="field"><span>Proxy (host:port or http://user:pass@host:port)</span><input type="text" data-k="proxy" placeholder="127.0.0.1:8080"></label>
      <label class="field"><span>Custom user agent (leave empty for default)</span><input type="text" data-k="userAgent"></label>`,
    torrents: `<h4>BitTorrent</h4>
      <label class="field"><span>Folder for torrents (empty = Downloads\\Torrents)</span><div class="row"><input type="text" data-k="torrentDir" style="flex:1"><button class="btn" data-browse="torrentDir">Browse…</button></div></label>
      <div class="row">
        <label class="field"><span>Listening port (0 = random)</span><input type="number" min="0" max="65535" data-k="torrentPort"></label>
        <label class="field"><span>Max peers per torrent</span><input type="number" min="5" max="500" data-k="torrentMaxPeers"></label>
      </div>
      <div class="row">
        <label class="field"><span>Upload limit (KB/s, 0 = none)</span><input type="number" min="0" data-k="torrentUploadLimit" data-kb></label>
        <label class="field"><span>Stop seeding at ratio (0 = never)</span><input type="number" min="0" step="0.1" data-k="torrentRatioLimit"></label>
      </div>
      <label class="check"><input type="checkbox" data-k="torrentSeed"> Seed after downloading</label>
      <label class="check"><input type="checkbox" data-k="torrentAskFiles"> Let me choose files before a torrent starts</label>
      <label class="check"><input type="checkbox" data-k="torrentDht"> Find peers with DHT</label>
      <label class="check"><input type="checkbox" data-k="torrentUtp"> Use µTP connections</label>
      <label class="check"><input type="checkbox" data-k="torrentUpnp"> Open the port on my router (UPnP / NAT-PMP)</label>
      <label class="check"><input type="checkbox" data-k="torrentExtraTrackers"> Add popular public trackers</label>
      <p class="hint">Port, DHT, µTP and UPnP changes take effect after restarting the app.</p>`,
    media: `<h4>Video and audio sites</h4>
      <p class="hint">Video downloads use <b>yt-dlp</b> for YouTube and over a thousand other sites. With <b>ffmpeg</b> installed it can merge the best video and audio and convert to MP3.</p>
      <div class="probe" id="mStatus">Checking…</div>
      <div class="row" style="margin-bottom:12px"><button class="btn primary" id="mInstall">Install / update yt-dlp</button><button class="btn" id="mFfmpeg">Install ffmpeg</button></div>
      <label class="check"><input type="checkbox" data-k="autoUpdateYtdlp"> Keep yt-dlp up to date automatically (checked once a day)</label>
      <label class="check"><input type="checkbox" data-k="mediaAutoDetect"> Use the video downloader automatically for known video sites</label>
      <label class="field"><span>Default quality</span><select data-k="mediaQuality">${['best', '2160', '1440', '1080', '720', '480', '360', 'audio'].map((q) => `<option value="${q}">${q === 'best' ? 'Best available' : q === 'audio' ? 'Audio only (MP3)' : q + 'p'}</option>`).join('')}</select></label>
      <label class="field"><span>Use cookies from browser (for sign-in-only videos)</span><select data-k="mediaCookiesBrowser"><option value="">Don't use cookies</option><option value="chrome">Chrome</option><option value="edge">Edge</option><option value="firefox">Firefox</option><option value="brave">Brave</option><option value="opera">Opera</option><option value="vivaldi">Vivaldi</option></select></label>
      <label class="field"><span>yt-dlp path (optional)</span><input type="text" data-k="ytdlpPath"></label>
      <label class="field"><span>ffmpeg path (optional)</span><input type="text" data-k="ffmpegPath"></label>`,
    browser: `<h4>Browser integration</h4>
      <p class="hint">Install the browser extension in Chrome, Edge, Brave or Opera to send downloads, links and videos to this app.</p>
      <ol class="hint" style="padding-left:18px;line-height:1.7">
        <li>Open <code class="path">chrome://extensions</code> (or <code class="path">edge://extensions</code>) and turn on <b>Developer mode</b>.</li>
        <li>Click <b>Load unpacked</b> and choose the extension folder: <button class="btn small" id="bFolder">Open extension folder</button></li>
      </ol>
      <label class="check"><input type="checkbox" data-k="browserIntegration"> Accept downloads from the browser extension</label>
      <label class="check"><input type="checkbox" data-k="browserShowDialog"> Show the add dialog for downloads from the browser</label>
      <div class="row">
        <label class="field"><span>Ignore browser downloads smaller than (KB, 0 = take all)</span><input type="number" min="0" data-k="browserMinSize" data-kb></label>
        <label class="field"><span>Local port</span><input type="number" min="1024" max="65535" data-k="browserPort"></label>
      </div>
      <p class="hint">Status: <b id="bStatus"></b></p>`,
    scheduler: `<h4>Scheduler</h4>
      <p class="hint">Scheduled downloads start at the start time and pause at the stop time. Use <b>Schedule</b> in the add dialog or "Add to scheduler" in the right-click menu.</p>
      <label class="check"><input type="checkbox" data-k="scheduler.enabled"> Turn on the scheduler</label>
      <div class="row">
        <label class="field"><span>Start at</span><input type="time" data-k="scheduler.start"></label>
        <label class="field"><span>Stop at</span><input type="time" data-k="scheduler.stop"></label>
      </div>
      <div class="field"><span>Days</span><div class="days">${days.map((d, n) => `<label><input type="checkbox" data-day="${n}" ${s.scheduler.days.includes(n) ? 'checked' : ''}> ${d}</label>`).join('')}</div></div>`,
    about: `<h4>About Open Source Download Manager</h4>
      <p>Version ${esc(state.version)} · OSDM for Windows. Free and open source (MIT).</p>
      <p class="hint">Multi-connection HTTP/HTTPS downloads with resume, BitTorrent and magnet links (WebTorrent), video sites (yt-dlp), scheduler, speed limits and browser integration.</p>
      <div class="probe" id="upStatus">Checking update status…</div>
      <div class="row" style="margin-bottom:10px"><button class="btn primary" id="upCheck">Check for updates</button><button class="btn" id="upAction" hidden></button></div>
      <label class="check"><input type="checkbox" data-k="autoCheckUpdates"> Check for updates automatically</label>
      <label class="check"><input type="checkbox" data-k="autoDownloadUpdates"> Download updates in the background and install them when the app restarts</label>
      <div class="row" style="margin-top:10px"><button class="btn" id="abLog">Open log file</button><button class="btn" id="abData">Open data folder</button><button class="btn" id="abExport">Export links…</button><button class="btn" id="abImport">Import links…</button></div>`
  }
  const names = { general: 'General', downloads: 'Downloads', connection: 'Connection', security: 'Safety', sites: 'Site rules', torrents: 'BitTorrent', media: 'Video sites', browser: 'Browser', scheduler: 'Scheduler', about: 'About' }
  const { el, close } = openModal(`
    <header><h3>Settings</h3><button class="icon-btn" data-close><i data-icon="x"></i></button></header>
    <div class="body"><div class="settings">
      <nav>${Object.keys(panes).map((k) => `<button data-pane="${k}">${names[k]}</button>`).join('')}</nav>
      <div class="pane" id="setPane"></div>
    </div></div>
    <footer><div class="grow"></div><button class="btn" data-close>Cancel</button><button class="btn primary" id="setSave">Save</button></footer>`, { wide: true })

  const getK = (k) => k.split('.').reduce((o, p) => o?.[p], s)
  const setK = (k, v) => { const parts = k.split('.'); const last = parts.pop(); parts.reduce((o, p) => o[p], s)[last] = v }

  const show = (name) => {
    $$('[data-pane]', el).forEach((b) => b.classList.toggle('active', b.dataset.pane === name))
    const pane = $('#setPane', el)
    pane.innerHTML = panes[name]
    for (const inp of $$('[data-k]', pane)) {
      const v = getK(inp.dataset.k)
      if (inp.type === 'checkbox') inp.checked = !!v
      else if ('kb' in inp.dataset) inp.value = kb(v)
      else inp.value = v ?? ''
      inp.addEventListener('change', () => {
        let val = inp.type === 'checkbox' ? inp.checked : inp.type === 'number' ? Number(inp.value) : inp.value
        if ('kb' in inp.dataset) val = Number(inp.value) * 1024
        setK(inp.dataset.k, val)
      })
    }
    for (const d of $$('[data-day]', pane)) {
      d.addEventListener('change', () => {
        s.scheduler.days = $$('[data-day]', pane).filter((x) => x.checked).map((x) => Number(x.dataset.day))
      })
    }
    for (const b of $$('[data-browse]', pane)) {
      b.onclick = async () => {
        const dir = await api.invoke('choose-folder', getK(b.dataset.browse))
        if (dir) { setK(b.dataset.browse, dir); pane.querySelector(`[data-k="${b.dataset.browse}"]`).value = dir }
      }
    }
    if (name === 'media') setupMediaPane(pane)
    if (name === 'sites') setupRulesPane(pane, s)
    if (name === 'browser') {
      $('#bFolder', pane).onclick = () => api.invoke('show-extension-folder')
      $('#bStatus', pane).textContent = state.integrationOk ? `listening on 127.0.0.1:${state.settings.browserPort}` : 'not running (port busy or turned off)'
    }
    if (name === 'about') {
      setupUpdatePane(pane)
      $('#abLog', pane).onclick = () => api.invoke('open-log')
      $('#abData', pane).onclick = () => api.invoke('open-data-dir')
      $('#abExport', pane).onclick = () => api.invoke('export-list').then((ok) => ok && toast('Links exported', 'ok'))
      $('#abImport', pane).onclick = async () => {
        const text = await api.invoke('import-list')
        if (text) { close(); openAddDialog({ urls: text.split(/\r?\n/).filter(Boolean) }) }
      }
    }
  }
  $$('[data-pane]', el).forEach((b) => { b.onclick = () => show(b.dataset.pane) })
  show(tab)
  $('#setSave', el).onclick = async () => {
    const { windowBounds, ...patch } = s
    patch.siteRules = (s.siteRules || []).filter((r) => r.host && r.host.trim()).map((r) => ({ ...r, host: r.host.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '') }))
    state.settings = await api.invoke('settings', patch)
    applyTheme(systemDark)
    renderStatusBar()
    toast('Settings saved', 'ok')
    close()
  }
}

function renderUpdateStatus (pane, st) {
  const box = $('#upStatus', pane)
  const action = $('#upAction', pane)
  if (!box || !st) return
  action.hidden = true
  box.classList.toggle('err', st.state === 'error')
  const text = {
    idle: `You have version ${st.current}.`,
    dev: 'Updates are only available in the installed app (this is a development build).',
    checking: 'Checking for updates…',
    none: `Version ${st.current} is the latest version.`,
    available: `Version ${st.version} is available (you have ${st.current}).`,
    downloading: `Downloading version ${st.version || ''}… ${st.percent || 0}%`,
    downloaded: `Version ${st.version} is ready to install.`,
    error: 'Could not check for updates: ' + (st.error || 'unknown error')
  }[st.state] || ''
  box.textContent = text
  if (st.state === 'available') {
    action.hidden = false
    action.textContent = st.portable ? 'Open download page' : 'Download update'
    action.onclick = () => api.invoke(st.portable ? 'open-releases' : 'update-download')
  } else if (st.state === 'downloaded') {
    action.hidden = false
    action.textContent = 'Restart and install'
    action.onclick = () => api.invoke('update-install')
  }
}

async function setupUpdatePane (pane) {
  renderUpdateStatus(pane, await api.invoke('update-status'))
  const off = api.on('update-status', (st) => renderUpdateStatus(pane, st))
  new MutationObserver((_m, obs) => { if (!document.body.contains(pane) || !pane.querySelector('#upStatus')) { off(); obs.disconnect() } }).observe(document.body, { childList: true, subtree: true })
  $('#upCheck', pane).onclick = () => api.invoke('update-check')
}

async function setupMediaPane (pane) {
  const status = $('#mStatus', pane)
  const ytBtn = $('#mInstall', pane)
  const ffBtn = $('#mFfmpeg', pane)
  const refresh = async () => {
    const m = await api.invoke('media-status')
    status.innerHTML = `${icon('video')}<span>yt-dlp: <b>${m.ytdlp ? esc(m.version || 'installed') : 'not installed'}</b> · ffmpeg: <b>${m.ffmpeg ? (m.ffmpegManaged ? 'installed' : 'found') : 'not installed'}</b></span>`
    ytBtn.textContent = m.ytdlp ? 'Update yt-dlp' : 'Install yt-dlp'
    ffBtn.textContent = m.ffmpeg ? 'Reinstall ffmpeg' : 'Install ffmpeg (≈90 MB)'
  }
  refresh()
  const run = async (btn, channel, what) => {
    ytBtn.disabled = ffBtn.disabled = true
    const off = api.on('media-install-progress', ({ got, total }) => {
      status.textContent = `Downloading ${what}… ${fmtBytes(got)}${total ? ' / ' + fmtBytes(total) : ''}`
    })
    try {
      await api.invoke(channel)
      toast(`${what} installed`, 'ok')
    } catch (err) {
      toast(`Could not install ${what}: ` + err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'err')
    } finally {
      off()
      ytBtn.disabled = ffBtn.disabled = false
      refresh()
    }
  }
  ytBtn.onclick = () => run(ytBtn, 'media-install', 'yt-dlp')
  ffBtn.onclick = () => run(ffBtn, 'media-install-ffmpeg', 'ffmpeg')
}

// ---------------- actions ----------------

const actions = {
  add: () => { if (!modalOpen()) openAddDialog() },
  grab: () => { if (!modalOpen()) openGrabPrompt() },
  stats: () => { if (!modalOpen()) openStats() },
  'add-torrent': async () => {
    const files = await api.invoke('choose-file', [{ name: 'Torrent files', extensions: ['torrent'] }])
    for (const f of files) await api.invoke('add', { torrentPath: f, start: 'now' })
    if (files.length) toast(files.length === 1 ? 'Torrent added' : `${files.length} torrents added`, 'ok')
  },
  resume: () => api.invoke('resume', selectedIds()),
  pause: () => api.invoke('pause', selectedIds()),
  delete: () => confirmDelete(),
  'move-up': () => api.invoke('move', selectedIds(), 'up'),
  'move-down': () => api.invoke('move', selectedIds(), 'down'),
  'resume-all': () => api.invoke('resume-all'),
  'pause-all': () => api.invoke('pause-all'),
  scheduler: () => { if (!modalOpen()) openSettings('scheduler') },
  settings: () => { if (!modalOpen()) openSettings('general') }
}
$$('[data-action]').forEach((b) => b.addEventListener('click', () => actions[b.dataset.action]()))

$$('#sidebar a').forEach((a) => a.addEventListener('click', () => {
  $$('#sidebar a').forEach((x) => x.classList.toggle('active', x === a))
  state.filter = a.dataset.filter
  render()
}))

$$('.list th').forEach((th) => th.addEventListener('click', () => {
  if (justResized) return
  const key = th.dataset.sort
  state.sort = { key, desc: state.sort.key === key ? !state.sort.desc : key !== 'filename' }
  $$('.list th').forEach((x) => x.classList.remove('sorted', 'desc'))
  th.classList.add('sorted')
  if (state.sort.desc) th.classList.add('desc')
  render()
}))

$('#search').addEventListener('input', (e) => { state.search = e.target.value.trim(); render() })
$('#tableWrap').addEventListener('mousedown', (e) => {
  if (!e.target.closest('tr') && e.button === 0) { state.selected.clear(); afterSelectionChange() }
})
$$('#detailTabs button').forEach((b) => b.addEventListener('click', () => { state.detailTab = b.dataset.tab; refreshDetails(true) }))
$('#closeDetails').addEventListener('click', () => { state.detailsOpen = false; $('#details').hidden = true })
$('#altSpeed').addEventListener('click', async () => {
  state.settings = await api.invoke('settings', { altSpeedActive: !state.settings.altSpeedActive })
  renderStatusBar()
})

// ---------------- keyboard ----------------

document.addEventListener('keydown', async (e) => {
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)
  if (modalOpen()) return
  if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); openAddDialog() } else if (e.ctrlKey && e.key.toLowerCase() === 'o') { e.preventDefault(); actions['add-torrent']() } else if (e.ctrlKey && e.key.toLowerCase() === 'g') { e.preventDefault(); actions.grab() } else if (e.ctrlKey && e.key === ',') { e.preventDefault(); openSettings() } else if (e.ctrlKey && e.key.toLowerCase() === 'f') { e.preventDefault(); $('#search').focus() }
  if (typing) return
  if (e.ctrlKey && e.key.toLowerCase() === 'a') {
    e.preventDefault()
    state.selected = new Set(visibleItems().map((i) => i.id))
    afterSelectionChange()
  } else if (e.ctrlKey && e.key.toLowerCase() === 'v') {
    const text = (await api.invoke('read-clipboard')).trim()
    if (text) openAddDialog({ urls: text.split(/\s+/).filter((x) => /^(https?:|ftps?:|magnet:)/i.test(x)) })
  } else if (e.key === 'Delete') confirmDelete()
  else if (e.key === ' ' && state.selected.size) {
    e.preventDefault()
    const sel = selectedItems()
    if (sel.some((i) => ACTIVE.has(i.status) || i.status === 'queued')) api.invoke('pause', selectedIds())
    else api.invoke('resume', selectedIds())
  } else if (e.key === 'Enter' && state.selected.size === 1) onRowDblClick([...state.selected][0])
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    const list = visibleItems().map((i) => i.id)
    if (!list.length) return
    let n = list.indexOf(state.anchor)
    n = e.key === 'ArrowDown' ? Math.min(list.length - 1, n + 1) : Math.max(0, n - 1)
    selectOnly(list[n])
    rowEls.get(list[n])?.scrollIntoView({ block: 'nearest' })
  }
})

// ---------------- drag & drop ----------------

let dragDepth = 0
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('#dropOverlay').hidden = false })
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#dropOverlay').hidden = true } })
window.addEventListener('dragover', (e) => e.preventDefault())
window.addEventListener('drop', async (e) => {
  e.preventDefault()
  dragDepth = 0
  $('#dropOverlay').hidden = true
  const files = [...e.dataTransfer.files]
  const torrents = files.map((f) => api.pathForFile(f)).filter((p) => /\.torrent$/i.test(p))
  for (const p of torrents) await api.invoke('add', { torrentPath: p, start: 'now' })
  if (torrents.length) toast(`${torrents.length} torrent(s) added`, 'ok')
  const text = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain')
  const urls = (text || '').split(/\s+/).filter((x) => /^(https?:|ftps?:|magnet:)/i.test(x))
  if (urls.length) openAddDialog({ urls })
})

// ---------------- events from main ----------------

// Rows whose data changed since the last paint; null means "repaint all".
let dirtyRows = null
let renderQueued = false

function scheduleRender () {
  if (renderQueued) return
  renderQueued = true
  requestAnimationFrame(() => {
    renderQueued = false
    render()
  })
}

function applyState (msg) {
  if (msg.full !== false) {
    state.items = msg.items
    state.byId = new Map(msg.items.map((i) => [i.id, i]))
    dirtyRows = null
  } else {
    for (const id of msg.removed) state.byId.delete(id)
    for (const item of msg.changed) {
      state.byId.set(item.id, item)
      if (dirtyRows) dirtyRows.add(item.id)
    }
    state.items = [...state.byId.values()]
  }
  state.totals = msg.totals
  pushSpeedSample(msg.totals)
  scheduleRender()
}

api.on('state', applyState)
api.on('settings', (s) => { state.settings = s; applyTheme(systemDark); renderStatusBar() })
api.on('theme', (t) => { systemDark = t === 'dark'; applyTheme(systemDark) })
api.on('prompt-add', (data) => openAddDialog(data || {}))
api.on('prompt-grab', (data) => openGrabber(data || {}))
api.on('select-files', (payload) => openSelectFiles(payload))
let announcedUpdate = null
api.on('update-status', (st) => {
  if (st.state === 'downloaded' && announcedUpdate !== st.version) {
    announcedUpdate = st.version
    toast(`Version ${st.version} is ready. Open Settings > About to restart and install it.`, 'ok')
  }
})

async function init () {
  const r = await api.invoke('init')
  state.settings = r.settings
  state.version = r.version
  state.speedHistory = r.speedHistory || []
  state.integrationOk = r.integrationOk
  systemDark = r.dark
  applyTheme(systemDark)
  $('#sIntegration').textContent = r.integrationOk ? 'Browser integration on' : ''
  $(`.list th[data-sort="addedAt"]`).classList.add('sorted', 'desc')
  applyState(r)
  applyColumns()
  setupColumnResizing()
  drawSpeedGraph()
  refreshDiskSpace()
  setInterval(refreshDiskSpace, 15000)
  if (!state.settings.welcomeDone) openWelcome()
  clearInterval(detailsTimer)
  detailsTimer = setInterval(() => { if (!$('#details').hidden) refreshDetails(false) }, 1000)
}
init()
