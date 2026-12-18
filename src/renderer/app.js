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
const t = (s) => window.osdmI18n?.t(s) ?? s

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

// Window background (Mica/acrylic) and accent colour.
let look = { material: 'none', supportsMaterial: false, accent: '#2f6bff' }

function applyLook (l) {
  if (l) look = l
  const root = document.documentElement
  root.classList.toggle('see-through', look.material !== 'none')
  const a = look.accent || '#2f6bff'
  root.style.setProperty('--accent', a)
  root.classList.add('accented')
  // Dark text on light accents (yellow, light green), white on the rest.
  const [r, g, b] = [1, 3, 5].map((n) => parseInt(a.slice(n, n + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
  root.style.setProperty('--on-accent', lum > 0.4 ? '#111318' : '#ffffff')
  drawSpeedGraph()
}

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

// ---------------- thumbnails ----------------

const thumbs = new Map() // id -> { key, url }
const THUMB_CATS = new Set(['Video', 'Images', 'Music'])
const wantsThumb = (i) => (i.hasFile && THUMB_CATS.has(i.category)) || !!i.thumbnail
const thumbKey = (i) => `${i.hasFile ? 'f' : 'r'}|${i.thumbnail || ''}|${i.path || ''}`

async function loadThumb (i, size = 96) {
  const key = thumbKey(i) + '|' + size
  const have = thumbs.get(i.id + ':' + size)
  if (have && have.key === key) return have.url
  thumbs.set(i.id + ':' + size, { key, url: have?.url || '' })
  const url = await api.invoke('thumb', i.id, size).catch(() => null)
  thumbs.set(i.id + ':' + size, { key, url: url || '' })
  return url || ''
}

const thumbObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue
    const tr = e.target
    const i = state.byId.get(tr.dataset.id)
    if (i && wantsThumb(i)) showRowThumb(tr, i)
  }
}, { root: document.getElementById('tableWrap'), rootMargin: '200px' })

async function showRowThumb (tr, i) {
  const url = await loadThumb(i, 64)
  const img = tr.querySelector('.thumb')
  if (!img) return
  if (url) { if (img.src !== url) img.src = url; img.hidden = false; tr.classList.add('has-thumb') } else { img.hidden = true; tr.classList.remove('has-thumb') }
}

function buildRow (i) {
  const tr = document.createElement('tr')
  tr.dataset.id = i.id
  tr.id = 'row-' + i.id
  tr.setAttribute('aria-selected', 'false')
  tr.innerHTML = `
    <td data-col="name"><div class="name">${icon('cat-' + (i.category || 'Other'), i.category || 'Other')}<img class="thumb" alt="" hidden><span class="fn"></span><span class="row-actions"></span></div></td>
    <td data-col="size" class="num size"></td>
    <td data-col="progress"><div class="prog"><div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100"><div></div></div><small></small></div></td>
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
  thumbObserver.observe(tr)
  tr.draggable = true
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
  if (tr.dataset.status && tr.dataset.status !== i.status && (i.status === 'completed' || i.status === 'seeding') && ACTIVE.has(tr.dataset.status)) {
    tr.classList.add('just-done')
    setTimeout(() => tr.classList.remove('just-done'), 1700)
  }
  if (wantsThumb(i) && tr.dataset.thumbKey !== thumbKey(i)) {
    tr.dataset.thumbKey = thumbKey(i)
    const r = tr.getBoundingClientRect()
    if (r.bottom > 0 && r.top < innerHeight) showRowThumb(tr, i)
  }
  const pbar = tr.querySelector('.bar')
  const pv = String(Math.floor(progressOf(i) * 100))
  if (pbar.getAttribute('aria-valuenow') !== pv) { pbar.setAttribute('aria-valuenow', pv); pbar.setAttribute('aria-label', 'Progress ' + pv + '%') }
  announceChange(tr, i)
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
    entries.push('-',
      { label: 'Sort by queue order', icon: state.sort.key === 'order' ? 'check' : 'queue', run: () => setSort('order', false) },
      { label: 'Group by date', icon: state.settings.groupByDate ? 'check' : 'clock', run: async () => { state.settings = await api.invoke('settings', { groupByDate: !state.settings.groupByDate }); render() } },
      '-', { label: 'Reset columns', icon: 'refresh', run: () => { colPrefs = { widths: {}, hidden: [] }; saveColumns(); applyColumns() } })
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

// ---------------- date groups ----------------

const groupEls = new Map()
const collapsedGroups = new Set(JSON.parse(localStorage.getItem('osdm.collapsed') || '[]'))
const grouping = () => !!state.settings.groupByDate && state.sort.key === 'addedAt'

function groupOf (t) {
  const now = new Date()
  const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  if (t >= day0) return 'Today'
  if (t >= day0 - 864e5) return 'Yesterday'
  if (t >= day0 - 6 * 864e5) return 'Earlier this week'
  const d = new Date(t)
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth()) return 'Earlier this month'
  return d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
}

function groupEl (label, count) {
  let tr = groupEls.get(label)
  if (!tr) {
    tr = document.createElement('tr')
    tr.className = 'group'
    tr.innerHTML = '<td colspan="7"><button class="group-btn" aria-expanded="true"><i class="chev"></i><span class="glabel"></span><b class="gcount"></b></button></td>'
    tr.querySelector('.glabel').textContent = label
    tr.querySelector('button').addEventListener('click', () => {
      if (collapsedGroups.has(label)) collapsedGroups.delete(label)
      else collapsedGroups.add(label)
      localStorage.setItem('osdm.collapsed', JSON.stringify([...collapsedGroups]))
      render()
    })
    groupEls.set(label, tr)
  }
  const collapsed = collapsedGroups.has(label)
  tr.classList.toggle('collapsed', collapsed)
  tr.querySelector('button').setAttribute('aria-expanded', String(!collapsed))
  // Span only the columns on screen, or the table grows empty columns.
  const span = String(visibleColumnCount())
  const td = tr.firstElementChild
  if (td.getAttribute('colspan') !== span) td.setAttribute('colspan', span)
  const c = String(count)
  if (tr.querySelector('.gcount').textContent !== c) tr.querySelector('.gcount').textContent = c
  return tr
}

let colCountCache = { key: '', n: 7 }
function visibleColumnCount () {
  const key = innerWidth + '|' + colPrefs.hidden.join()
  if (colCountCache.key !== key) colCountCache = { key, n: $$('.list th[data-col]').filter((th) => getComputedStyle(th).display !== 'none').length || 1 }
  return colCountCache.n
}

/** Rows the user can actually see (not inside a collapsed group), in order. */
function shownItems () {
  const list = visibleItems()
  if (!grouping() || !collapsedGroups.size) return list
  return list.filter((i) => !collapsedGroups.has(groupOf(i.addedAt || 0)))
}

// ---------------- drag to reorder ----------------

const DRAG_TYPE = 'application/x-osdm-ids'
let dropTarget = null

function clearDropMarks () {
  if (dropTarget) dropTarget.classList.remove('drop-before', 'drop-after')
  dropTarget = null
}

function setupRowDrag () {
  const tbody = $('#rows')
  tbody.addEventListener('dragstart', (e) => {
    const tr = e.target.closest('tr[data-id]')
    if (!tr) return
    if (!state.selected.has(tr.dataset.id)) selectOnly(tr.dataset.id)
    e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(selectedIds()))
    e.dataTransfer.effectAllowed = 'move'
    document.body.classList.add('row-dragging')
  })
  tbody.addEventListener('dragend', () => { document.body.classList.remove('row-dragging'); clearDropMarks() })
  tbody.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes(DRAG_TYPE)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    const tr = e.target.closest('tr[data-id]')
    if (!tr) return
    const r = tr.getBoundingClientRect()
    const after = e.clientY > r.top + r.height / 2
    if (dropTarget !== tr) clearDropMarks()
    dropTarget = tr
    tr.classList.toggle('drop-after', after)
    tr.classList.toggle('drop-before', !after)
  })
  tbody.addEventListener('drop', async (e) => {
    if (!e.dataTransfer.types.includes(DRAG_TYPE)) return
    e.preventDefault()
    e.stopPropagation()
    const target = dropTarget
    const after = target?.classList.contains('drop-after')
    clearDropMarks()
    document.body.classList.remove('row-dragging')
    if (!target) return
    const ids = JSON.parse(e.dataTransfer.getData(DRAG_TYPE) || '[]')
    await api.invoke('move-to', ids, target.dataset.id, after)
    if (state.sort.key !== 'order') {
      setSort('order', false)
      toast('Showing the list in queue order', 'ok')
    }
  })
}

function setSort (key, desc) {
  state.sort = { key, desc }
  $$('.list th').forEach((x) => x.classList.remove('sorted', 'desc'))
  const th = $(`.list th[data-sort="${key}"]`)
  if (th) { th.classList.add('sorted'); if (desc) th.classList.add('desc') }
  render()
}

// ---------------- rename ----------------

function startRename (id) {
  const i = state.byId.get(id)
  const tr = rowEls.get(id)
  if (!i || !tr) return
  if (i.type === 'torrent') { toast('Torrents keep the names chosen by their creator', 'err'); return }
  if (i.type === 'media' && i.status !== 'completed') { toast('Video downloads can be renamed once they finish', 'err'); return }
  tr.scrollIntoView({ block: 'nearest' })
  const fn = tr.querySelector('.fn')
  const input = document.createElement('input')
  input.className = 'rename'
  input.value = i.filename || ''
  input.setAttribute('aria-label', 'New file name')
  fn.hidden = true
  fn.after(input)
  input.focus()
  const dot = input.value.lastIndexOf('.')
  input.setSelectionRange(0, dot > 0 ? dot : input.value.length)
  let done = false
  const finish = async (save) => {
    if (done) return
    done = true
    const name = input.value.trim()
    input.remove()
    fn.hidden = false
    if (save && name && name !== i.filename) {
      const err = await api.invoke('rename', id, name)
      if (err) toast(err, 'err')
    }
    rowEls.get(id)?.focus?.()
  }
  input.addEventListener('keydown', (e) => {
    e.stopPropagation()
    if (e.key === 'Enter') finish(true)
    else if (e.key === 'Escape') finish(false)
  })
  input.addEventListener('blur', () => finish(true))
  for (const ev of ['mousedown', 'dblclick', 'click']) input.addEventListener(ev, (e) => e.stopPropagation())
}

// ---------------- per-download speed limit ----------------

function openSpeedLimitMenu (x, y, ids) {
  const items = ids.map((id) => state.byId.get(id)).filter(Boolean)
  const current = items.length === 1 ? items[0].speedLimit || 0 : -1
  const set = (v) => { for (const i of items) api.invoke('item-options', i.id, { speedLimit: v }) }
  const opt = (label, v) => ({ label, icon: current === v ? 'check' : 'turtle', run: () => set(v) })
  openMenu(x, y, [
    opt('No limit', 0),
    '-',
    opt('256 KB/s', 256 * 1024), opt('512 KB/s', 512 * 1024), opt('1 MB/s', 1024 ** 2),
    opt('2 MB/s', 2 * 1024 ** 2), opt('5 MB/s', 5 * 1024 ** 2), opt('10 MB/s', 10 * 1024 ** 2),
    '-',
    { label: 'Other…', icon: 'gear', run: () => openCustomLimit(items, current) }
  ])
}

function openCustomLimit (items, current) {
  const { el, close } = openModal(`
    <header><h3>Speed limit</h3><button class="icon-btn" data-close aria-label="Close"><i data-icon="x"></i></button></header>
    <div class="body"><label class="field"><span>Limit for ${items.length === 1 ? esc(items[0].filename) : items.length + ' downloads'} (KB/s, 0 = no limit)</span>
      <input type="number" id="lim" min="0" value="${current > 0 ? Math.round(current / 1024) : 0}" autofocus></label></div>
    <footer><div class="grow"></div><button class="btn" data-close>Cancel</button><button class="btn primary" id="limOk">Set limit</button></footer>`)
  const ok = () => {
    const v = Math.max(0, Number($('#lim', el).value) || 0) * 1024
    for (const i of items) api.invoke('item-options', i.id, { speedLimit: v })
    close()
  }
  $('#limOk', el).onclick = ok
  $('#lim', el).addEventListener('keydown', (e) => { if (e.key === 'Enter') ok() })
}

// ---------------- selection action bar ----------------

function updateSelectionBar () {
  const bar = $('#selBar')
  const sel = selectedItems()
  const show = sel.length >= 2
  if (bar.hidden === show) bar.hidden = !show
  if (!show) return
  $('#selCount').textContent = `${sel.length} selected`
  $('[data-sel="resume"]', bar).disabled = !sel.some((i) => ['paused', 'error', 'scheduled', 'queued'].includes(i.status))
  $('[data-sel="pause"]', bar).disabled = !sel.some((i) => ACTIVE.has(i.status) || ['queued', 'seeding', 'scheduled'].includes(i.status))
}

async function moveSelectedToFolder () {
  const ids = selectedIds()
  if (!ids.length) return
  const dir = await api.invoke('choose-folder', state.settings.downloadDir)
  if (!dir) return
  const r = await api.invoke('relocate', ids, dir)
  if (r.errors.length) toast(r.errors[0], 'err')
  if (r.moved) toast(`${r.moved} moved to ${dir}` + (r.skipped ? ` · ${r.skipped} still downloading or torrents, left in place` : ''), 'ok')
  else if (r.skipped) toast('Downloads in progress and torrents cannot be moved', 'err')
}

function setupSelectionBar () {
  const bar = $('#selBar')
  bar.addEventListener('mousedown', (e) => e.stopPropagation())
  bar.addEventListener('click', (e) => {
    const b = e.target.closest('button')
    if (!b) return
    const act = b.dataset.sel
    if (act === 'resume') actions.resume()
    else if (act === 'pause') actions.pause()
    else if (act === 'top') api.invoke('move', selectedIds(), 'top')
    else if (act === 'folder') moveSelectedToFolder()
    else if (act === 'limit') { const r = b.getBoundingClientRect(); openSpeedLimitMenu(r.left, r.top - 330, selectedIds()) }
    else if (act === 'delete') confirmDelete()
    else if (act === 'clear') { state.selected.clear(); afterSelectionChange() }
  })
}

// ---------------- command palette (Ctrl+K) ----------------

function paletteCommands () {
  const one = state.selected.size === 1 ? state.byId.get([...state.selected][0]) : null
  const any = state.selected.size > 0
  const cmds = [
    { label: 'Add download…', icon: 'plus', keys: 'Ctrl+N', run: () => openAddDialog() },
    { label: 'Open torrent file…', icon: 'magnet', keys: 'Ctrl+O', run: () => actions['add-torrent']() },
    { label: 'Pick links from a page…', icon: 'scan', keys: 'Ctrl+G', run: () => openGrabPrompt() },
    { label: 'Resume all', icon: 'playall', run: () => actions['resume-all']() },
    { label: 'Pause all', icon: 'pause', run: () => actions['pause-all']() },
    { label: 'Statistics', icon: 'chart', run: () => openStats() },
    { label: 'Activity log', icon: 'list', run: () => openActivity() },
    { label: 'Open mini window', icon: 'arrow', run: () => api.invoke('mini-window', true) },
    { label: (state.settings.altSpeedActive ? 'Turn off' : 'Turn on') + ' alternative speed limit', icon: 'turtle', run: () => $('#altSpeed').click() },
    { label: 'Clear finished downloads from the list', icon: 'check', run: () => api.invoke('clear-completed') },
    { label: 'Settings', icon: 'gear', keys: 'Ctrl+,', run: () => openSettings('general') },
    { label: 'Settings: Appearance and language', icon: 'gear', run: () => openSettings('general') },
    { label: 'Settings: Scheduler', icon: 'clock', run: () => openSettings('scheduler') },
    { label: 'Settings: Site rules', icon: 'gear', run: () => openSettings('sites') },
    { label: 'Settings: Browser extension', icon: 'link', run: () => openSettings('browser') },
    { label: 'Theme: dark', icon: 'gear', run: () => api.invoke('settings', { theme: 'dark' }) },
    { label: 'Theme: light', icon: 'gear', run: () => api.invoke('settings', { theme: 'light' }) },
    { label: 'Theme: same as Windows', icon: 'gear', run: () => api.invoke('settings', { theme: 'system' }) },
    { label: 'Sort by queue order', icon: 'queue', run: () => setSort('order', false) },
    { label: 'Sort by date added', icon: 'clock', run: () => setSort('addedAt', true) },
    { label: (state.settings.groupByDate ? 'Stop grouping' : 'Group') + ' the list by date', icon: 'list', run: async () => { state.settings = await api.invoke('settings', { groupByDate: !state.settings.groupByDate }); render() } }
  ]
  for (const a of $$('#sidebar a')) cmds.push({ label: t('Show') + ': ' + a.querySelector('.lbl').textContent.trim(), icon: 'list', run: () => a.click() })
  if (any) {
    cmds.push(
      { label: 'Selected: resume', icon: 'play', run: () => actions.resume() },
      { label: 'Selected: pause', icon: 'pause', run: () => actions.pause() },
      { label: 'Selected: move to top of queue', icon: 'up', run: () => api.invoke('move', selectedIds(), 'top') },
      { label: 'Selected: move to another folder…', icon: 'folder', run: () => moveSelectedToFolder() },
      { label: 'Selected: speed limit…', icon: 'turtle', run: () => openCustomLimit(selectedItems(), -1) },
      { label: 'Selected: delete…', icon: 'trash', keys: 'Del', run: () => confirmDelete() }
    )
  }
  if (one) {
    cmds.push(
      { label: 'Selected: rename', icon: 'file', keys: 'F2', run: () => startRename(one.id) },
      { label: 'Selected: open folder', icon: 'folder', run: () => api.invoke('open-folder', one.id) },
      { label: 'Selected: copy address', icon: 'copy', run: () => api.invoke('copy', one.url) }
    )
  }
  // Searching matches what is on screen, in the chosen language.
  return cmds.map((c) => ({ ...c, label: t(c.label) }))
}

function scoreMatch (label, q) {
  if (!q) return 1
  const l = label.toLowerCase()
  const words = q.toLowerCase().split(/\s+/).filter(Boolean)
  let score = 0
  for (const w of words) {
    const at = l.indexOf(w)
    if (at < 0) return 0
    score += at === 0 || /[\s:]/.test(l[at - 1]) ? 3 : 1
  }
  return score
}

function openPalette () {
  if (modalOpen()) return
  const cmds = paletteCommands()
  const { el, close } = openModal(`
    <div class="palette" role="combobox" aria-expanded="true" aria-haspopup="listbox" aria-owns="palList">
      <div class="pal-input">${icon('scan')}<input id="palQ" placeholder="Type a command or the name of a download" aria-label="Command" aria-autocomplete="list" aria-controls="palList" autocomplete="off" spellcheck="false"></div>
      <div class="pal-list" id="palList" role="listbox" aria-label="Commands"></div>
      <div class="pal-foot"><span><kbd>↑</kbd> <kbd>↓</kbd> choose</span><span><kbd>Enter</kbd> run</span><span><kbd>Esc</kbd> close</span></div>
    </div>`, { palette: true })
  const input = $('#palQ', el)
  const list = $('#palList', el)
  let shown = []
  let active = 0
  const paint = () => {
    const q = input.value.trim()
    const scored = cmds.map((c) => ({ c, s: scoreMatch(c.label, q) })).filter((x) => x.s > 0)
    if (q) scored.sort((a, b) => b.s - a.s)
    shown = scored.map((x) => x.c).slice(0, 40)
    if (q.length >= 2) {
      const ql = q.toLowerCase()
      const hits = state.items.filter((i) => String(i.filename || '').toLowerCase().includes(ql)).slice(0, 8)
      for (const i of hits) shown.push({ file: true, label: i.filename, sub: STATUS_LABEL[i.status] || i.status, icon: 'cat-' + (i.category || 'Other'), run: () => revealItem(i.id) })
    }
    active = Math.min(active, Math.max(0, shown.length - 1))
    list.innerHTML = shown.length
      ? shown.map((c, n) => `<div class="pal-item${n === active ? ' active' : ''}" role="option" id="pal-${n}" aria-selected="${n === active}" data-n="${n}">${icon(c.icon)}<span class="grow${c.file ? ' no-i18n' : ''}">${esc(c.label)}</span>${c.sub ? `<small>${esc(c.sub)}</small>` : ''}${c.keys ? `<kbd>${esc(c.keys)}</kbd>` : ''}</div>`).join('')
      : '<div class="pal-none">No matching commands</div>'
    input.setAttribute('aria-activedescendant', shown.length ? 'pal-' + active : '')
    list.querySelector('.active')?.scrollIntoView({ block: 'nearest' })
  }
  const run = (n) => { const c = shown[n]; if (!c) return; close(); setTimeout(() => c.run(), 0) }
  input.addEventListener('input', () => { active = 0; paint() })
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(shown.length - 1, active + 1); paint() } else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(0, active - 1); paint() } else if (e.key === 'Enter') { e.preventDefault(); run(active) }
  })
  list.addEventListener('mousemove', (e) => { const it = e.target.closest('.pal-item'); if (it && Number(it.dataset.n) !== active) { active = Number(it.dataset.n); paint() } })
  list.addEventListener('click', (e) => { const it = e.target.closest('.pal-item'); if (it) run(Number(it.dataset.n)) })
  paint()
  input.focus()
}

/** Show a download in the list: clear filters hiding it, open its group, select it. */
function revealItem (id) {
  const i = state.byId.get(id)
  if (!i) return
  if (!matchesFilter(i)) {
    state.search = ''
    $('#search').value = ''
    if (!matchesFilter(i)) $('#sidebar a[data-filter="all"]').click()
  }
  if (grouping()) collapsedGroups.delete(groupOf(i.addedAt || 0))
  render()
  selectOnly(id)
  revealRow(id, 'center')
}

// ---------------- activity log ----------------

const ACT_META = {
  added: ['plus', 'Added'], done: ['check', 'Finished'], failed: ['alert', 'Failed'], retry: ['refresh', 'Retrying'],
  scan: ['scan', 'Scanned'], threat: ['alert', 'Threat found'], extracted: ['unpack', 'Extracted'], 'extract-failed': ['alert', 'Extraction failed'], info: ['list', 'Note']
}
const ACT_FILTERS = [['all', 'Everything'], ['done', 'Finished'], ['failed', 'Problems'], ['retry', 'Retries'], ['scan', 'Scans'], ['extracted', 'Extraction']]
const actMatches = (f, e) => f === 'all' || e.kind === f || (f === 'failed' && ['failed', 'threat', 'extract-failed'].includes(e.kind)) || (f === 'scan' && e.kind === 'threat') || (f === 'extracted' && e.kind === 'extract-failed')
let activityView = null

async function openActivity () {
  if (modalOpen()) return
  let entries = await api.invoke('activity')
  let filter = 'all'
  const { el, close } = openModal(`
    <header><h3>Activity</h3><button class="icon-btn" data-close aria-label="Close"><i data-icon="x"></i></button></header>
    <div class="act-filters" role="tablist" aria-label="Show">${ACT_FILTERS.map(([k, l]) => `<button class="chip${k === 'all' ? ' on' : ''}" role="tab" aria-selected="${k === 'all'}" data-f="${k}">${l}</button>`).join('')}</div>
    <div class="body act-body" id="actBody" role="log" aria-live="polite"></div>
    <footer><button class="btn" id="actClear">Clear history</button><div class="grow"></div><button class="btn primary" data-close>Close</button></footer>`,
  { wide: true, onClose: () => { activityView = null } })
  const body = $('#actBody', el)
  const paint = () => {
    const list = entries.filter((e) => actMatches(filter, e)).reverse()
    if (!list.length) { body.innerHTML = '<p class="muted act-empty">Nothing here yet. Finished, failed, retried, scanned and extracted downloads are listed here.</p>'; return }
    let html = ''
    let day = ''
    for (const e of list.slice(0, 300)) {
      const d = new Date(e.t).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })
      if (d !== day) { day = d; html += `<h4 class="act-day">${esc(d)}</h4>` }
      const [ic, label] = ACT_META[e.kind] || ACT_META.info
      const exists = e.id && state.byId.has(e.id)
      html += `<div class="act-row k-${esc(e.kind)}"${exists ? ` data-id="${esc(e.id)}" tabindex="0" role="button" aria-label="${esc(label + ': ' + e.name)}. Show in list"` : ''}>
        ${icon(ic)}<time>${new Date(e.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
        <span class="act-kind">${esc(label)}</span><span class="act-name" title="${esc(e.name)}">${esc(e.name)}</span>
        <span class="act-text" title="${esc(e.text)}">${esc(e.text)}</span></div>`
    }
    body.innerHTML = html
  }
  activityView = (e) => { entries.push(e); if (entries.length > 500) entries.shift(); paint() }
  $$('.act-filters .chip', el).forEach((b) => b.addEventListener('click', () => {
    filter = b.dataset.f
    $$('.act-filters .chip', el).forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-selected', String(x === b)) })
    paint()
  }))
  const go = (row) => { if (row?.dataset.id) { close(); revealItem(row.dataset.id) } }
  body.addEventListener('click', (e) => go(e.target.closest('.act-row')))
  body.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(e.target.closest('.act-row')) } })
  $('#actClear', el).onclick = async () => { await api.invoke('activity-clear'); entries = []; paint() }
  paint()
}

// ---------------- screen reader announcements ----------------

function say (text) {
  const el = $('#srLive')
  el.textContent = ''
  setTimeout(() => { el.textContent = text }, 30)
}

function announceChange (tr, i) {
  const was = tr.dataset.status
  if (!was || was === i.status) return
  if (i.status === 'completed' && ACTIVE.has(was)) say(`${i.filename} finished downloading`)
  else if (i.status === 'error') say(`${i.filename} failed: ${i.error || ''}`)
}

// ---------------- sidebar collapse ----------------

function setupSidebar () {
  const sb = $('#sidebar')
  const narrow = matchMedia('(max-width: 1100px)')
  const isCollapsed = () => {
    const pref = localStorage.getItem('osdm.sidebar')
    return pref === 'collapsed' || (narrow.matches && pref !== 'expanded')
  }
  const apply = () => {
    const collapsed = isCollapsed()
    document.body.classList.toggle('side-collapsed', collapsed)
    const btn = $('#sideToggle')
    btn.setAttribute('aria-expanded', String(!collapsed))
    btn.title = collapsed ? 'Expand sidebar' : 'Collapse sidebar'
    btn.setAttribute('aria-label', btn.title)
  }
  // Narrow windows show icons only unless the user expands the sidebar.
  narrow.addEventListener('change', apply)
  $('#sideToggle').addEventListener('click', () => {
    localStorage.setItem('osdm.sidebar', isCollapsed() ? 'expanded' : 'collapsed')
    apply()
  })
  for (const a of $$('#sidebar a')) {
    a.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); a.click() }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const all = $$('#sidebar a')
        const n = all.indexOf(a) + (e.key === 'ArrowDown' ? 1 : -1)
        all[Math.max(0, Math.min(all.length - 1, n))].focus()
      }
    })
  }
  sb.addEventListener('click', (e) => {
    const a = e.target.closest('a[data-filter]')
    if (!a) return
    for (const x of $$('#sidebar a')) x.setAttribute('aria-current', String(x === a))
  })
  $('#sidebar a.active')?.setAttribute('aria-current', 'true')
  apply()
}

function moveCursor (list, n, extend) {
  if (!list.length) return
  n = Math.max(0, Math.min(list.length - 1, n))
  const id = list[n]
  if (extend && state.anchor) {
    // Shift+arrows: grow the selection from where it started.
    const from = list.indexOf(state.selectFrom ?? state.anchor)
    state.selectFrom = list[from]
    state.selected = new Set(list.slice(Math.min(from, n), Math.max(from, n) + 1))
    state.anchor = id
    afterSelectionChange()
  } else {
    state.selectFrom = null
    selectOnly(id)
  }
  revealRow(id, 'nearest')
  const i = state.byId.get(id)
  if (i) say(`${i.filename}, ${STATUS_LABEL[i.status] || i.status}, ${Math.floor(progressOf(i) * 100)} percent${state.selected.size > 1 ? ', ' + state.selected.size + ' selected' : ''}`)
}

// Long lists draw only the entries near the viewport (rows and date headers); two spacer rows keep the scroll bar honest.
const VIRTUAL_MIN = 120
const OVERSCAN = 20
const HEAD_H = 33
let rowH = 0
let groupH = 34
let model = [] // { i: item } or { g: label, n: count }
let offsets = [0] // top of every entry in px, plus the total height at the end
let win = { from: 0, to: 0, total: 0 }
let spacerTop = null
let spacerBottom = null

function makeSpacer () {
  const tr = document.createElement('tr')
  tr.className = 'spacer'
  tr.setAttribute('aria-hidden', 'true')
  tr.innerHTML = '<td colspan="7" style="padding:0;border:0"></td>'
  return tr
}

function windowFor () {
  const wrap = $('#tableWrap')
  const top = Math.max(0, wrap.scrollTop - HEAD_H)
  const bottom = top + wrap.clientHeight
  const at = (y) => {
    let lo = 0
    let hi = model.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (offsets[mid] <= y) lo = mid; else hi = mid - 1
    }
    return Math.max(0, lo)
  }
  return { from: Math.max(0, at(top) - OVERSCAN), to: Math.min(model.length, at(bottom) + 1 + OVERSCAN) }
}

/** Scroll a row into view, even when it is outside the drawn window. */
function revealRow (id, block = 'nearest') {
  let tr = rowEls.get(id)
  if (!tr) {
    const k = model.findIndex((e) => e.i && e.i.id === id)
    if (k < 0) return
    const wrap = $('#tableWrap')
    wrap.scrollTop = Math.max(0, offsets[k] + HEAD_H - (block === 'center' ? wrap.clientHeight / 2 : 80))
    render()
    tr = rowEls.get(id)
  }
  tr?.scrollIntoView({ block })
}

function render () {
  const tbody = $('#rows')
  const list = visibleItems()
  const groups = grouping() ? new Map() : null
  if (groups) for (const i of list) { const g = groupOf(i.addedAt || 0); groups.set(g, (groups.get(g) || 0) + 1) }
  model = []
  if (groups) {
    let cur = null
    for (const i of list) {
      const g = groupOf(i.addedAt || 0)
      if (g !== cur) { cur = g; model.push({ g, n: groups.get(g) }) }
      if (!collapsedGroups.has(g)) model.push({ i })
    }
  } else for (const i of list) model.push({ i })
  const virtual = model.length > VIRTUAL_MIN
  const ih = rowH || 37
  offsets = new Array(model.length + 1)
  let y = 0
  for (let k = 0; k < model.length; k++) { offsets[k] = y; y += model[k].g !== undefined ? groupH : ih }
  offsets[model.length] = y
  let from = 0
  let to = model.length
  if (virtual) ({ from, to } = windowFor())
  // The date header the first drawn row belongs to stays drawn, so it can stick to the top.
  let lead = null
  if (virtual && from > 0 && model[from].g === undefined) {
    for (let k = from - 1; k >= 0; k--) if (model[k].g !== undefined) { lead = model[k]; break }
  }
  const slice = model.slice(from, to)
  win = { from, to, total: model.length }
  const ids = new Set()
  for (const e of slice) if (e.i) ids.add(e.i.id)
  for (const [id, tr] of rowEls) {
    if (!state.byId.has(id) || (virtual && !ids.has(id))) {
      tr.remove()
      rowEls.delete(id)
      thumbObserver.unobserve(tr)
    } else if (!ids.has(id)) tr.remove()
  }
  let prev = null
  const place = (el) => {
    const expected = prev ? prev.nextSibling : tbody.firstChild
    if (expected !== el) tbody.insertBefore(el, expected)
    prev = el
  }
  const usedGroups = new Set()
  if (virtual) {
    spacerTop ||= makeSpacer()
    place(spacerTop)
    spacerTop.firstChild.style.height = Math.max(0, offsets[from] - (lead ? groupH : 0)) + 'px'
  } else if (spacerTop?.parentNode) { spacerTop.remove(); spacerBottom?.remove() }
  if (lead) { place(groupEl(lead.g, lead.n)); usedGroups.add(lead.g) }
  for (const e of slice) {
    if (e.g !== undefined) { place(groupEl(e.g, e.n)); usedGroups.add(e.g); continue }
    const i = e.i
    let tr = rowEls.get(i.id)
    const fresh = !tr
    if (fresh) {
      tr = buildRow(i)
      rowEls.set(i.id, tr)
      // Rows that scroll back into view must show the current selection.
      if (state.selected.has(i.id)) { tr.classList.add('sel'); tr.setAttribute('aria-selected', 'true') }
      if (i.id === state.anchor) tr.classList.add('cursor')
      if (firstPaintDone && Date.now() - (i.addedAt || 0) < 4000) {
        tr.classList.add('fresh')
        setTimeout(() => tr.classList.remove('fresh'), 400)
      }
    }
    if (fresh || !dirtyRows || dirtyRows.has(i.id)) {
      updateRow(tr, i)
      dirtyRows?.delete(i.id)
    }
    place(tr)
  }
  if (virtual) {
    spacerBottom ||= makeSpacer()
    place(spacerBottom)
    spacerBottom.firstChild.style.height = (offsets[model.length] - offsets[to]) + 'px'
    spacerTop.firstChild.colSpan = spacerBottom.firstChild.colSpan = visibleColumnCount()
  }
  // Row heights are measured, not assumed: font size, density and zoom all change them.
  const sampleRow = slice.find((e) => e.i && rowEls.has(e.i.id))
  const rh = sampleRow ? rowEls.get(sampleRow.i.id).getBoundingClientRect().height : 0
  const sampleGroup = slice.find((e) => e.g !== undefined)
  const gh = sampleGroup ? groupEl(sampleGroup.g, sampleGroup.n).getBoundingClientRect().height : 0
  let remeasure = false
  if (rh > 10 && Math.abs(rh - rowH) > 0.5) { rowH = rh; remeasure = virtual }
  if (gh > 10 && Math.abs(gh - groupH) > 0.5) { groupH = gh; remeasure = remeasure || virtual }
  if (remeasure) scheduleRender()
  for (const [g, el] of groupEls) if (!usedGroups.has(g)) { el.remove(); if (!groups) groupEls.delete(g) }
  // Rows hidden by the filter stay dirty until they are shown again.
  if (!dirtyRows) dirtyRows = new Set(state.items.filter((x) => !ids.has(x.id)).map((x) => x.id))
  $('#empty').hidden = list.length > 0
  for (const id of [...state.selected]) if (!state.byId.has(id)) state.selected.delete(id)
  firstPaintDone = true
  renderCounts()
  renderStatusBar()
  updateToolbar()
}
let firstPaintDone = false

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
  updateSelectionBar()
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
    const list = shownItems().map((i) => i.id)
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
  for (const [id, tr] of rowEls) {
    const on = state.selected.has(id)
    tr.classList.toggle('sel', on)
    tr.setAttribute('aria-selected', String(on))
    tr.classList.toggle('cursor', id === state.anchor)
  }
  const cur = state.anchor && rowEls.get(state.anchor)
  if (cur?.id) $('#list').setAttribute('aria-activedescendant', cur.id)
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
  const hist = itemSpeeds.get(d.id)
  const peak = hist?.length ? Math.max(...hist) : 0
  const avg = hist?.length ? hist.reduce((a, b) => a + b, 0) / hist.length : 0
  let side = ''
  if (wantsThumb(d)) side += `<img class="dthumb" alt="" hidden>`
  if (hist && hist.length > 1) side += `<div class="dgraph"><canvas aria-label="Speed over the last two minutes"></canvas><small>Peak ${fmtSpeed(peak) || '0 B/s'} · average ${fmtSpeed(avg) || '0 B/s'}</small></div>`
  let html = (side ? `<div class="dside">${side}</div>` : '') + '<dl class="kv">' + rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd title="${esc(v)}">${esc(v)}</dd>`).join('')
  html += `<dt>Save to</dt><dd class="wrap"><code class="path">${esc(d.path || d.dir || '—')}</code></dd>`
  html += `<dt>Address</dt><dd class="wrap"><code class="path">${esc(d.url)}</code></dd>`
  if (d.infoHash) html += `<dt>Info hash</dt><dd class="wrap"><code class="path">${esc(d.infoHash)}</code></dd>`
  if (d.referer) html += `<dt>Referrer</dt><dd class="wrap"><code class="path">${esc(d.referer)}</code></dd>`
  body.innerHTML = '<div class="dgen">' + html + '</dl></div>'
  const c = body.querySelector('.dgraph canvas')
  if (c) drawItemGraph(c, hist)
  const img = body.querySelector('.dthumb')
  if (img) {
    const cached = thumbs.get(d.id + ':160')
    if (cached?.url) { img.src = cached.url; img.hidden = false }
    loadThumb(d, 160).then((url) => { if (url && img.isConnected) { img.src = url; img.hidden = false } })
  }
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
  const pri = (f) => `<select data-pri="${f.index}" aria-label="Priority of ${esc(f.path)}"><option value="high"${f.priority === 'high' ? ' selected' : ''}>High</option><option value="normal"${!f.priority || f.priority === 'normal' ? ' selected' : ''}>Normal</option><option value="low"${f.priority === 'low' ? ' selected' : ''}>Low</option></select>`
  body.innerHTML = `<div class="row" style="margin-bottom:8px">
      <button class="btn small" data-f="all">Select all</button><button class="btn small" data-f="none">Select none</button>
      <label class="check" style="margin:0 0 0 8px" title="Fetch pieces from the start of the file first, so you can play it while it downloads"><input type="checkbox" id="seqBox" ${d.sequential ? 'checked' : ''}> Download in order (play while downloading)</label>
      <div class="grow"></div><button class="btn small primary" data-f="apply">Apply selection</button></div>
    <div class="files-list">${files.map((f) => `<label><input type="checkbox" data-idx="${f.index}" ${f.selected ? 'checked' : ''}>
      <span title="${esc(f.path)}">${esc(f.path)}</span><small>${fmtBytes(f.downloaded)} / ${fmtBytes(f.length)}</small>
      ${pri(f)}<button class="btn small" type="button" data-play="${f.index}" ${f.downloaded > 0 ? '' : 'disabled'} title="Open this file with its default app">Play</button></label>`).join('')}</div>`
  body.querySelectorAll('input[data-idx]').forEach((cb) => cb.addEventListener('change', () => { body.dataset.filesDirty = '1' }))
  body.querySelector('[data-f="all"]').onclick = () => { body.querySelectorAll('input[data-idx]').forEach((x) => { x.checked = true }); body.dataset.filesDirty = '1' }
  body.querySelector('[data-f="none"]').onclick = () => { body.querySelectorAll('input[data-idx]').forEach((x) => { x.checked = false }); body.dataset.filesDirty = '1' }
  body.querySelector('#seqBox').onchange = (e) => api.invoke('item-options', d.id, { sequential: e.target.checked })
  body.querySelectorAll('[data-pri]').forEach((sel) => { sel.onchange = () => api.invoke('file-priority', d.id, Number(sel.dataset.pri), sel.value) })
  body.querySelectorAll('[data-play]').forEach((b) => {
    b.onpointerdown = () => api.invoke('torrent-open-file', d.id, Number(b.dataset.play)).then((e) => e && toast(e, 'err'))
  })
  body.querySelector('[data-f="apply"]').onclick = async () => {
    const idx = [...body.querySelectorAll('input[data-idx]:checked')].map((x) => Number(x.dataset.idx))
    if (!idx.length) return toast('Select at least one file', 'err')
    await api.invoke('select-files', d.id, idx)
    delete body.dataset.filesDirty
    toast('File selection updated', 'ok')
  }
}

function detailPeers (body, d) {
  const peers = d.peerList || []
  const h = d.health
  const pct = (x) => Math.round((x || 0) * 100)
  let head = ''
  if (h) {
    const verdict = h.unavailable > 0.02 && h.seeds === 0 ? 'May not finish: some pieces are not available from any connected peer.' : h.seeds === 0 && peers.length === 0 ? 'Looking for peers…' : 'Healthy'
    head += `<p class="hint" style="margin:0 0 8px"><b>Seeds</b> ${h.seeds} · <b>Peers</b> ${h.peers} · <b>Missing pieces nobody has</b> ${pct(h.unavailable)}% — ${esc(verdict)}</p>`
  }
  if (d.pieces && d.pieces.length) {
    head += `<div class="pmap" role="img" aria-label="Piece map, ${pct(d.pieces.reduce((a, b) => a + b, 0) / d.pieces.length)} percent of pieces downloaded">${d.pieces.map((v) => `<i style="opacity:${(0.12 + v * 0.88).toFixed(2)}"></i>`).join('')}</div>`
  }
  if (d.trackers && d.trackers.length) {
    head += `<details class="trackers"><summary>${d.trackers.length} trackers</summary><ul>${d.trackers.map((t) => `<li class="no-i18n">${esc(t)}</li>`).join('')}</ul></details>`
  }
  body.innerHTML = head + `<table class="seg-table"><thead><tr><th>Address</th><th>Client</th><th>Type</th><th>Down</th><th>Up</th><th></th></tr></thead><tbody>
    ${peers.map((p) => `<tr><td>${esc(p.address)}</td><td>${esc(p.client)}</td><td>${esc(p.type)}</td><td>${fmtSpeed(p.down)}</td><td>${fmtSpeed(p.up)}</td><td><button class="btn small" type="button" data-ban="${esc(p.address)}" title="Disconnect and never connect to this peer again">Ban</button></td></tr>`).join('') ||
    '<tr><td colspan="6" class="muted">No connected peers.</td></tr>'}</tbody></table>`
  body.querySelectorAll('[data-ban]').forEach((b) => {
    b.onpointerdown = () => { api.invoke('ban-peer', d.id, b.dataset.ban); toast('Peer banned', 'ok') }
  })
}

function detailOptions (body, d) {
  const kb = d.speedLimit ? Math.round(d.speedLimit / 1024) : 0
  const upkb = d.uploadLimit ? Math.round(d.uploadLimit / 1024) : 0
  body.innerHTML = `<div class="row">
      <label class="field"><span>Speed limit for this download (KB/s, 0 = none)</span><input type="number" min="0" id="optLimit" value="${kb}"></label>
      ${d.type === 'http' || d.type === 'ftp' ? `<label class="field"><span>Connections</span><input type="number" min="1" max="32" id="optConns" value="${d.connectionsSetting || 8}"></label>` : ''}
      ${d.type === 'torrent' ? `<label class="field"><span>Upload limit for this torrent (KB/s, 0 = none)</span><input type="number" min="0" id="optUp" value="${upkb}"></label>` : ''}
    </div>
    ${d.type === 'torrent' ? `<div class="row">
      <label class="field"><span>Stop seeding at ratio (0 = never)</span><input type="number" min="0" step="0.1" id="optRatio" value="${d.ratioLimit ?? state.settings.torrentRatioLimit}"></label>
      <label class="field"><span>Stop seeding after (hours, 0 = never)</span><input type="number" min="0" step="1" id="optHours" value="${d.seedTimeLimit ?? state.settings.torrentSeedHours ?? 0}"></label>
    </div>` : ''}
    <label class="field"><span>Tags (comma separated)</span><input type="text" id="optTags" value="${esc((d.tags || []).join(', '))}" placeholder="movies, linux, work"></label>
    ${d.type !== 'torrent' ? `<label class="field"><span>Download address (use "Refresh" when a link has expired; progress is kept)</span>
      <div class="row"><input type="text" id="optUrl" value="${esc(d.url)}" style="flex:1"><button class="btn" id="optUrlBtn">Refresh link</button></div></label>` : ''}
    <button class="btn primary" id="optSave">Save options</button>`
  body.querySelector('#optSave').onclick = async () => {
    const patch = { speedLimit: Number($('#optLimit').value || 0) * 1024, tags: $('#optTags').value }
    if ($('#optConns')) patch.connections = Number($('#optConns').value)
    if ($('#optRatio')) patch.ratioLimit = Number($('#optRatio').value)
    if ($('#optHours')) patch.seedTimeLimit = Number($('#optHours').value)
    if ($('#optUp')) patch.uploadLimit = Number($('#optUp').value || 0) * 1024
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

/** Torrent settings extras: network status, VPN adapter list, create-a-torrent. */
async function setupTorrentPane (pane, s) {
  const status = $('#tNet', pane)
  const sel = $('#tVpn', pane)
  try {
    const n = await api.invoke('torrent-net')
    status.textContent = n.started
      ? `Listening on port ${n.port || 'random'} · ${n.upnp ? 'router port opening (UPnP) is on' : 'UPnP is off, you may need to forward the port yourself'} · ${n.vpnBlocked ? 'paused: VPN is down' : 'network OK'}`
      : 'The torrent engine starts with your first torrent.'
    const cur = s.torrentVpnAdapter || ''
    const names = [...new Set([...n.adapters.map((a) => a.name), ...(cur ? [cur] : [])])]
    sel.innerHTML = '<option value="">Off</option>' + names.map((x) => `<option value="${esc(x)}"${x === cur ? ' selected' : ''}>${esc(x)}${n.adapters.some((a) => a.name === x) ? '' : ' (not connected)'}</option>`).join('')
  } catch { status.textContent = '' }
  sel.onchange = () => { s.torrentVpnAdapter = sel.value }
  $('#tCreateFile', pane).onclick = () => createTorrentFlow(false, pane)
  $('#tCreateFolder', pane).onclick = () => createTorrentFlow(true, pane)
}

async function createTorrentFlow (folder, pane) {
  const r = await api.invoke('create-torrent', {
    folder,
    trackers: $('#tNewTrackers', pane).value,
    isPrivate: $('#tNewPrivate', pane).checked,
    seed: $('#tNewSeed', pane).checked
  }).catch((e) => ({ error: e.message }))
  if (r?.error) return toast('Could not create the torrent: ' + r.error, 'err')
  if (r?.file) toast(r.seeding ? 'Torrent created and now seeding' : 'Torrent created', 'ok')
}

function setupRssPane (pane, s) {
  s.rssFeeds = (s.rssFeeds || []).map((f) => ({ ...f }))
  const body = $('#rssBody', pane)
  const draw = () => {
    body.innerHTML = s.rssFeeds.map((f, n) => `<div class="rss-feed" data-n="${n}">
      <div class="row"><label class="check" style="margin:0"><input type="checkbox" data-f="enabled" ${f.enabled !== false ? 'checked' : ''}> On</label>
        <input type="text" data-f="name" placeholder="Name" value="${esc(f.name || '')}" style="width:140px">
        <input type="text" data-f="url" placeholder="Feed address (https://…)" value="${esc(f.url || '')}" style="flex:1">
        <button class="btn small" data-check="${n}" type="button">Check now</button>
        <button class="btn small" data-del="${n}" type="button" aria-label="Remove feed">Remove</button></div>
      <div class="row"><input type="text" data-f="include" placeholder="Only titles with… (words or /regex/, comma separated)" value="${esc(f.include || '')}" style="flex:1">
        <input type="text" data-f="exclude" placeholder="Skip titles with…" value="${esc(f.exclude || '')}" style="flex:1"></div>
      <div class="row"><input type="text" data-f="dir" placeholder="Folder (empty = default)" value="${esc(f.dir || '')}" style="flex:1">
        <label class="check" style="margin:0"><input type="checkbox" data-f="grabExisting" ${f.grabExisting ? 'checked' : ''}> Also get items already in the feed</label></div>
      <small class="muted">${f.error ? esc('Last check failed: ' + f.error) : f.checkedAt ? `Checked ${new Date(f.checkedAt).toLocaleString()}${f.lastAdded ? ` · added ${f.lastAdded}` : ''}` : 'Not checked yet'}</small>
    </div>`).join('') || '<p class="muted">No feeds yet. Add a podcast, a release feed or a torrent site feed and OSDM will download new matching items by itself.</p>'
    body.querySelectorAll('[data-f]').forEach((inp) => {
      inp.onchange = () => {
        const f = s.rssFeeds[Number(inp.closest('.rss-feed').dataset.n)]
        const key = inp.dataset.f
        f[key] = inp.type === 'checkbox' ? inp.checked : inp.value.trim()
        if (key === 'url') { f.seen = undefined; f.checkedAt = 0 }
      }
    })
    body.querySelectorAll('[data-del]').forEach((b) => { b.onclick = () => { s.rssFeeds.splice(Number(b.dataset.del), 1); draw() } })
    body.querySelectorAll('[data-check]').forEach((b) => {
      b.onclick = async () => {
        const f = s.rssFeeds[Number(b.dataset.check)]
        if (!f.url) return toast('Enter the feed address first', 'err')
        // Save first so the main process knows this feed, then check it.
        state.settings = await api.invoke('settings', { rssFeeds: s.rssFeeds })
        const rep = await api.invoke('rss-check', f.id)
        const r = rep?.[0]
        toast(!r ? 'Nothing checked' : r.error ? 'Feed error: ' + r.error : `${r.items} items in the feed, ${r.added} added`, r?.error ? 'err' : 'ok')
        s.rssFeeds = (state.settings.rssFeeds || []).map((x) => ({ ...x }))
        draw()
      }
    })
  }
  $('#rssAdd', pane).onclick = () => {
    s.rssFeeds.push({ id: 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: '', url: '', include: '', exclude: '', dir: '', enabled: true })
    draw()
    body.querySelector('.rss-feed:last-child [data-f="url"]')?.focus()
  }
  s._rssTouched = true
  draw()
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
    { label: 'Rename…', icon: 'file', disabled: !one || one.type === 'torrent', run: () => startRename(one.id) },
    { label: 'Speed limit', icon: 'turtle', run: () => openSpeedLimitMenu(x, y, selectedIds()) },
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

let menuOpener = null
function openMenu (x, y, entries, keyboard = false) {
  const m = $('#ctxMenu')
  if (m.hidden) menuOpener = document.activeElement
  m.innerHTML = ''
  for (const e of entries) {
    if (e === '-') { m.appendChild(document.createElement('hr')); continue }
    const b = document.createElement('button')
    b.setAttribute('role', 'menuitem')
    b.tabIndex = -1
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
  m.querySelector('button:not(:disabled)')?.focus({ preventScroll: true })
  void keyboard
}
function closeMenu () {
  const m = $('#ctxMenu')
  if (m.hidden) return
  m.hidden = true
  if (m.contains(document.activeElement) && menuOpener?.isConnected) menuOpener.focus({ preventScroll: true })
}
$('#ctxMenu').addEventListener('keydown', (e) => {
  const items = $$('#ctxMenu button:not(:disabled)')
  const n = items.indexOf(document.activeElement)
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); items[(n + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus() } else if (e.key === 'Home') { e.preventDefault(); items[0]?.focus() } else if (e.key === 'End') { e.preventDefault(); items.at(-1)?.focus() } else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); closeMenu() }
})
document.addEventListener('mousedown', (e) => { if (!e.target.closest('#ctxMenu')) closeMenu() })
window.addEventListener('blur', closeMenu)

// ---------------- modals ----------------

let modalSeq = 0
function openModal (html, { wide = false, onClose, palette = false } = {}) {
  const root = $('#modalRoot')
  const bd = document.createElement('div')
  bd.className = 'backdrop' + (palette ? ' top' : '')
  const titleId = 'mt' + (++modalSeq)
  bd.innerHTML = `<div class="modal ${wide ? 'wide' : ''} ${palette ? 'pal' : ''}" role="dialog" aria-modal="true">${html}</div>`
  root.appendChild(bd)
  hydrateIcons(bd)
  const h = bd.querySelector('h3')
  if (h) { h.id = titleId; bd.firstElementChild.setAttribute('aria-labelledby', titleId) } else bd.firstElementChild.setAttribute('aria-label', 'Commands')
  const opener = document.activeElement
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    bd.remove()
    onClose?.()
    if (opener && opener.isConnected && !modalOpen()) opener.focus?.()
  }
  bd.addEventListener('mousedown', (e) => { if (e.target === bd) close() })
  bd.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', close))
  bd.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); close() }
    if (e.key === 'Tab') {
      // Keep keyboard focus inside the dialog.
      const f = [...bd.querySelectorAll('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])')].filter((x) => !x.disabled && x.offsetParent !== null)
      if (!f.length) return
      const first = f[0]
      const last = f[f.length - 1]
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() } else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
    }
  })
  if (!bd.querySelector('[autofocus]')) setTimeout(() => { if (!bd.contains(document.activeElement)) (bd.querySelector('input, select, textarea, .btn.primary, button') || bd.firstElementChild).focus?.() }, 30)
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
      <svg viewBox="0 0 24 24" class="logo-big" aria-hidden="true"><defs><linearGradient id="wlt" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1c2a63"/><stop offset="1" stop-color="#0a0f24"/></linearGradient><linearGradient id="wlr" gradientUnits="userSpaceOnUse" x1="19" y1="14" x2="8" y2="4"><stop offset="0" stop-color="#22d3ee"/><stop offset=".5" stop-color="#3b82f6"/><stop offset="1" stop-color="#a855f7"/></linearGradient></defs><rect x="1" y="1" width="22" height="22" rx="6.2" fill="url(#wlt)"/><path d="M19 10A7.4 7.4 0 1 1 14.33 5.38" fill="none" stroke="url(#wlr)" stroke-width="2.3" stroke-linecap="round"/><path d="M19.17 5.15 11.86 12.54M15.85 12.26 11.86 12.54 12.1 8.55" fill="none" stroke="#fff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>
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
  const names = selectedItems().slice(0, 5).map((i) => `<li class="no-i18n">${esc(i.filename)}</li>`).join('')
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
      <label class="field"><span>Language</span><select data-k="language"><option value="system">${esc(t('Same as Windows'))}</option>${Object.entries(state.languages || {}).map(([k, v]) => `<option value="${k}" class="no-i18n">${esc(v)}</option>`).join('')}</select></label>
      <label class="field"><span>Theme</span><select data-k="theme"><option value="system">Same as Windows</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
      <div class="row">
        <label class="field"><span>Window background</span><select data-k="windowEffect" ${look.supportsMaterial ? '' : 'disabled title="Needs Windows 11"'}><option value="mica">Mica (Windows 11)</option><option value="acrylic">Acrylic (more see-through)</option><option value="none">Solid</option></select></label>
        <label class="field"><span>Accent colour</span><select data-k="accentColor">
          <option value="system">Same as Windows</option><option value="#2f6bff">Blue</option><option value="#7c3aed">Purple</option><option value="#db2777">Pink</option>
          <option value="#dc2626">Red</option><option value="#ea580c">Orange</option><option value="#16a34a">Green</option><option value="#0d9488">Teal</option><option value="#475569">Graphite</option></select></label>
      </div>
      <label class="check"><input type="checkbox" data-k="startWithWindows"> Start Open Source Download Manager when Windows starts</label>
      <label class="check"><input type="checkbox" data-k="startMinimized"> Start minimized to the tray</label>
      <label class="check"><input type="checkbox" data-k="closeToTray"> Closing the window keeps the app running in the tray</label>
      <label class="check"><input type="checkbox" data-k="trayAnimation"> Animate the tray icon while downloading</label>
      <label class="check"><input type="checkbox" data-k="miniOpen"> Show the mini window (always on top; drop links on it)</label>
      <label class="field" style="margin-top:10px"><span>Clicking the tray icon</span><select data-k="trayClick"><option value="popup">Shows a list of downloads</option><option value="window">Opens the main window</option></select></label>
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
      <div class="row">
        <label class="field"><span>Stop seeding after (hours, 0 = never)</span><input type="number" min="0" data-k="torrentSeedHours"></label>
        <label class="field"><span>Seed at most this many torrents at once (0 = no limit)</span><input type="number" min="0" data-k="torrentMaxSeeding"></label>
      </div>
      <div class="row">
        <label class="field"><span>Encryption</span><select data-k="torrentEncryption"><option value="off">Off</option><option value="prefer">Prefer encrypted</option><option value="require">Require encrypted</option></select></label>
        <label class="field"><span>Only use this network adapter (VPN kill switch)</span><select id="tVpn"><option value="">Off</option></select></label>
      </div>
      <p class="hint" id="tNet"></p>
      <label class="field"><span>Block list (address of a list of IPs to refuse, a web link or a file path; takes effect after restart)</span><input type="text" data-k="torrentBlocklist"></label>
      <label class="field"><span>Your own trackers (one per line, added to every torrent)</span><textarea data-k="torrentTrackers" rows="3" style="width:100%"></textarea></label>
      <label class="field"><span>Run this command when a torrent finishes (the path is in %OSDM_PATH%; empty = none)</span><input type="text" data-k="torrentScript" placeholder='e.g. explorer /select,"%OSDM_PATH%"'></label>
      <label class="check"><input type="checkbox" data-k="torrentSeed"> Seed after downloading</label>
      <label class="check"><input type="checkbox" data-k="torrentPex"> Exchange peers with other clients (PEX)</label>
      <label class="check"><input type="checkbox" data-k="torrentLsd"> Find peers on my local network</label>
      <label class="check"><input type="checkbox" data-k="torrentAskFiles"> Let me choose files before a torrent starts</label>
      <label class="check"><input type="checkbox" data-k="torrentDht"> Find peers with DHT</label>
      <label class="check"><input type="checkbox" data-k="torrentUtp"> Use µTP connections</label>
      <label class="check"><input type="checkbox" data-k="torrentUpnp"> Open the port on my router (UPnP / NAT-PMP)</label>
      <label class="check"><input type="checkbox" data-k="torrentExtraTrackers"> Add popular public trackers</label>
      <p class="hint">Port, DHT, µTP, UPnP, encryption and PEX changes take effect after restarting the app. With a VPN adapter chosen, all torrents pause when that adapter disappears and resume when it returns.</p>
      <h4>Make a torrent</h4>
      <label class="field"><span>Trackers (optional, one per line)</span><textarea id="tNewTrackers" rows="2" style="width:100%"></textarea></label>
      <label class="check"><input type="checkbox" id="tNewPrivate"> Private torrent (no DHT or peer exchange)</label>
      <label class="check"><input type="checkbox" id="tNewSeed" checked> Start seeding it right away</label>
      <div class="row"><button class="btn" id="tCreateFile" type="button">From a file…</button><button class="btn" id="tCreateFolder" type="button">From a folder…</button></div>`,
    rss: `<h4>RSS auto-download</h4>
      <p class="hint">OSDM checks each feed and adds new items that match your words. Feeds can carry magnet links, .torrent files or direct downloads. Items already in a feed are skipped the first time unless you tick the box.</p>
      <label class="field" style="max-width:260px"><span>Check every (minutes)</span><input type="number" min="5" data-k="rssIntervalMin"></label>
      <div id="rssBody"></div>
      <button class="btn" id="rssAdd" type="button">Add a feed</button>`,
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
      <label class="check"><input type="checkbox" data-k="browserRequireToken"> Only accept browsers I have approved (recommended)</label>
      <p class="hint">The first time the extension sends something, this app asks you to allow it. <button class="btn small" id="bReset" type="button">Forget all approved browsers</button></p>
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
  const names = { general: 'General', downloads: 'Downloads', connection: 'Connection', security: 'Safety', sites: 'Site rules', torrents: 'BitTorrent', rss: 'RSS feeds', media: 'Video sites', browser: 'Browser', scheduler: 'Scheduler', about: 'About' }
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
    if (name === 'torrents') setupTorrentPane(pane, s)
    if (name === 'rss') setupRssPane(pane, s)
    if (name === 'browser') {
      $('#bFolder', pane).onclick = () => api.invoke('show-extension-folder')
      $('#bReset', pane).onclick = async () => { await api.invoke('browser-reset-token'); toast('Approved browsers forgotten. Each one will ask again.', 'ok') }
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
    const { windowBounds, _rssTouched, ...patch } = s
    if (!_rssTouched) delete patch.rssFeeds
    else patch.rssFeeds = (s.rssFeeds || []).filter((f) => f.url && f.url.trim()).map((f) => ({ ...f, url: f.url.trim(), seen: (state.settings.rssFeeds || []).find((x) => x.id === f.id)?.seen ?? f.seen }))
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
  activity: () => { if (!modalOpen()) openActivity() },
  palette: () => openPalette(),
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
  if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); openAddDialog() } else if (e.ctrlKey && e.key.toLowerCase() === 'o') { e.preventDefault(); actions['add-torrent']() } else if (e.ctrlKey && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette() } else if (e.ctrlKey && e.key.toLowerCase() === 'g') { e.preventDefault(); actions.grab() } else if (e.ctrlKey && e.key === ',') { e.preventDefault(); openSettings() } else if (e.ctrlKey && e.key.toLowerCase() === 'f') { e.preventDefault(); $('#search').focus() }
  if (typing) return
  if (e.ctrlKey && e.key.toLowerCase() === 'a') {
    e.preventDefault()
    state.selected = new Set(shownItems().map((i) => i.id))
    afterSelectionChange()
  } else if (e.ctrlKey && e.key.toLowerCase() === 'v') {
    const text = (await api.invoke('read-clipboard')).trim()
    if (text) openAddDialog({ urls: text.split(/\s+/).filter((x) => /^(https?:|ftps?:|magnet:)/i.test(x)) })
  } else if (e.key === 'F2' && state.selected.size === 1) { e.preventDefault(); startRename([...state.selected][0]) } else if (e.key === 'Delete') confirmDelete()
  else if (e.key === ' ' && state.selected.size) {
    e.preventDefault()
    const sel = selectedItems()
    if (sel.some((i) => ACTIVE.has(i.status) || i.status === 'queued')) api.invoke('pause', selectedIds())
    else api.invoke('resume', selectedIds())
  } else if (e.key === 'Enter' && state.selected.size === 1) onRowDblClick([...state.selected][0])
  else if (['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageDown', 'PageUp'].includes(e.key) && !e.target.closest?.('#sidebar, .toolbar, .details, .selbar')) {
    e.preventDefault()
    const list = shownItems().map((i) => i.id)
    if (!list.length) return
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { if (state.selected.size) api.invoke('move', selectedIds(), e.key === 'ArrowUp' ? 'up' : 'down'); return }
    const cur = list.indexOf(state.anchor)
    const page = Math.max(1, Math.floor($('#tableWrap').clientHeight / 38) - 1)
    const n = { ArrowDown: cur + 1, ArrowUp: cur < 0 ? 0 : cur - 1, Home: 0, End: list.length - 1, PageDown: cur + page, PageUp: cur - page }[e.key]
    moveCursor(list, n, e.shiftKey)
    if (document.activeElement === document.body) $('#tableWrap').focus({ preventScroll: true })
  } else if ((e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) && state.selected.size) {
    e.preventDefault()
    const r = rowEls.get(state.anchor)?.getBoundingClientRect() || $('#tableWrap').getBoundingClientRect()
    showContextMenu(r.left + 40, r.top + r.height / 2, true)
  }
})

// ---------------- drag & drop ----------------

let dragDepth = 0
window.addEventListener('dragenter', (e) => { if (e.dataTransfer.types.includes(DRAG_TYPE)) return; e.preventDefault(); dragDepth++; $('#dropOverlay').hidden = false })
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#dropOverlay').hidden = true } })
window.addEventListener('dragover', (e) => e.preventDefault())
window.addEventListener('drop', async (e) => {
  e.preventDefault()
  if (e.dataTransfer.types.includes(DRAG_TYPE)) return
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

const itemSpeeds = new Map() // id -> last 2 minutes of speed samples

function drawItemGraph (canvas, data) {
  const dpr = devicePixelRatio || 1
  const w = canvas.clientWidth * dpr
  const h = canvas.clientHeight * dpr
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!data || data.length < 2) return
  const max = Math.max(1, ...data)
  const css = getComputedStyle(document.documentElement)
  const color = css.getPropertyValue('--accent').trim()
  const x = (n) => w - ((data.length - 1 - n) / 239) * w
  const y = (v) => h - 2 * dpr - (v / max) * (h - 6 * dpr)
  ctx.beginPath()
  data.forEach((v, n) => (n ? ctx.lineTo(x(n), y(v)) : ctx.moveTo(x(n), y(v))))
  ctx.strokeStyle = color
  ctx.lineWidth = 2 * dpr
  ctx.lineJoin = 'round'
  ctx.stroke()
  ctx.lineTo(x(data.length - 1), h)
  ctx.lineTo(x(0), h)
  ctx.closePath()
  ctx.globalAlpha = 0.16
  ctx.fillStyle = color
  ctx.fill()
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
  for (const i of state.byId.values()) {
    if (!(ACTIVE.has(i.status) || i.speed > 0 || itemSpeeds.has(i.id))) continue
    const h = itemSpeeds.get(i.id) || []
    h.push(i.status === 'seeding' ? (i.uploadSpeed || 0) : (i.speed || 0))
    if (h.length > 240) h.splice(0, h.length - 240)
    itemSpeeds.set(i.id, h)
    if (!ACTIVE.has(i.status) && i.status !== 'seeding' && h.slice(-6).every((v) => !v)) itemSpeeds.delete(i.id)
  }
  scheduleRender()
}

api.on('state', applyState)
// Column count changes with the window width (narrow windows hide columns).
window.addEventListener('resize', () => scheduleRender())
{
  const wrap = $('#tableWrap')
  wrap.addEventListener('scroll', () => {
    if (win.total <= VIRTUAL_MIN) return
    const want = windowFor()
    // Redraw only when the viewport gets close to the edge of what is drawn.
    if ((want.from < win.from + OVERSCAN / 2 && win.from > 0) || (want.to > win.to - OVERSCAN / 2 && win.to < win.total)) scheduleRender()
  }, { passive: true })
  new ResizeObserver(() => { if (win.total > VIRTUAL_MIN) scheduleRender() }).observe(wrap)
}
api.on('settings', (s) => { state.settings = s; applyTheme(systemDark); renderStatusBar() })
api.on('theme', (t) => { systemDark = t === 'dark'; applyTheme(systemDark); drawSpeedGraph() })
api.on('look', (l) => applyLook(l))
api.on('activity', (e) => activityView?.(e))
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
  const lang = await api.invoke('i18n').catch(() => null)
  state.languages = lang?.languages || { en: 'English' }
  window.osdmI18n.start({ ...(lang?.dict || {}), __lang: lang?.lang || 'en' })
  const r = await api.invoke('init')
  state.settings = r.settings
  state.version = r.version
  state.speedHistory = r.speedHistory || []
  state.integrationOk = r.integrationOk
  systemDark = r.dark
  applyTheme(systemDark)
  applyLook(r.look)
  $('#sIntegration').textContent = r.integrationOk ? 'Browser integration on' : ''
  $(`.list th[data-sort="addedAt"]`).classList.add('sorted', 'desc')
  applyState(r)
  applyColumns()
  setupColumnResizing()
  setupRowDrag()
  setupSelectionBar()
  setupSidebar()
  drawSpeedGraph()
  refreshDiskSpace()
  setInterval(refreshDiskSpace, 15000)
  if (!state.settings.welcomeDone) openWelcome()
  clearInterval(detailsTimer)
  detailsTimer = setInterval(() => { if (!$('#details').hidden) refreshDetails(false) }, 1000)
}
init()
