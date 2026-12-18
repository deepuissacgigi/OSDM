/* global icon, hydrateIcons */
const api = window.osdm
const $ = (s, r = document) => r.querySelector(s)
const mode = location.hash === '#tray' ? 'tray' : 'mini'
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const t = (s) => window.osdmI18n.t(s)

function fmtBytes (b) {
  if (!(b > 0)) return '0 B'
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++ }
  return `${b.toFixed(i && b < 100 ? 1 : 0)} ${u[i]}`
}
const fmtSpeed = (b) => fmtBytes(b) + '/s'
function fmtEta (s) {
  if (s == null || !isFinite(s)) return ''
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}
const STATUS = { queued: 'Queued', paused: 'Paused', error: 'Failed', scheduled: 'Scheduled', connecting: 'Connecting', downloading: 'Downloading', verifying: 'Verifying', processing: 'Processing', 'awaiting-selection': 'Choose files', completed: 'Completed', seeding: 'Seeding' }

document.body.classList.add(mode)
$('#' + mode).hidden = false
hydrateIcons(document.body)

function applyLook (s) {
  document.documentElement.classList.toggle('dark', !!s.dark)
  if (s.accent) document.documentElement.style.setProperty('--accent', s.accent)
}

function bar (p, status) {
  const w = p < 0 ? 0 : Math.round(p * 1000) / 10
  return `<div class="bar ${p < 0 ? 'indet' : ''} s-${status}"><div style="width:${w}%"></div></div>`
}

function renderMini (s) {
  $('#mSpeed').textContent = fmtSpeed(s.totals.down)
  $('#mActive').textContent = s.totals.active ? `${s.totals.active} ${t('active')}` : t('Idle')
  const body = $('#mBody')
  const list = s.running.slice(0, 2)
  if (!list.length) {
    body.innerHTML = `<div class="mini-hint">${icon('plus')}<span>${esc(t('Drop links or .torrent files here'))}</span></div>`
    return
  }
  body.innerHTML = list.map((i) => `
    <div class="mrow" title="${esc(i.filename)}">
      <div class="mname"><span>${esc(i.filename)}</span><small>${i.progress >= 0 ? Math.floor(i.progress * 100) + '%' : ''}</small></div>
      ${bar(i.progress, i.status)}
    </div>`).join('') + (s.totals.active > 2 ? `<small class="muted more">+${s.totals.active - 2} ${esc(t('more'))}</small>` : '')
}

function trayRow (i, kind) {
  const meta = kind === 'done'
    ? esc(fmtBytes(i.size))
    : i.status === 'downloading'
      ? `${esc(fmtSpeed(i.speed || 0))}${i.eta ? ' · ' + esc(fmtEta(i.eta)) : ''}`
      : esc(t(STATUS[i.status] || i.status))
  const running = ['connecting', 'downloading', 'verifying', 'processing', 'queued', 'seeding'].includes(i.status)
  const btn = kind === 'done'
    ? `<button class="ib" data-act="reveal" data-id="${esc(i.id)}" title="${esc(t('Show in folder'))}" aria-label="${esc(t('Show in folder'))}">${icon('folder')}</button>`
    : `<button class="ib" data-act="toggle" data-id="${esc(i.id)}" title="${esc(t(running ? 'Pause' : 'Resume'))}" aria-label="${esc(t(running ? 'Pause' : 'Resume') + ' ' + i.filename)}">${icon(running ? 'pause' : 'play')}</button>`
  return `<div class="trow" role="listitem">
    ${icon('cat-' + (i.category || 'Other'), i.category || 'Other')}
    <div class="tmain"><div class="tname" title="${esc(i.filename)}">${esc(i.filename)}</div>
      ${kind === 'done' ? '' : bar(i.progress, i.status)}
      <small class="muted">${meta}</small></div>${btn}</div>`
}

function renderTray (s) {
  const tot = s.totals
  $('#tSummary').textContent = tot.active ? `${tot.active} ${t('active')} · ↓ ${fmtSpeed(tot.down)}` + (tot.up ? ` · ↑ ${fmtSpeed(tot.up)}` : '') : t('Nothing downloading')
  $('#tAlt').classList.toggle('on', s.altSpeedActive)
  $('#tAlt').setAttribute('aria-pressed', String(s.altSpeedActive))
  let html = ''
  if (s.running.length) html += `<h4>${esc(t('Downloading'))}</h4>` + s.running.map((i) => trayRow(i, 'run')).join('')
  if (s.waiting.length) html += `<h4>${esc(t('Waiting'))}${s.waitingCount > s.waiting.length ? ` <small class="muted">(${s.waitingCount})</small>` : ''}</h4>` + s.waiting.map((i) => trayRow(i, 'wait')).join('')
  if (s.done.length) html += `<h4>${esc(t('Recently finished'))}</h4>` + s.done.map((i) => trayRow(i, 'done')).join('')
  if (!html) html = `<p class="muted empty">${esc(t('No downloads yet.'))}</p>`
  const body = $('#tBody')
  const focused = document.activeElement?.closest?.('[data-id]')
  const key = focused ? focused.dataset.act + focused.dataset.id : null
  body.innerHTML = html
  if (key) [...body.querySelectorAll('[data-id]')].find((b) => b.dataset.act + b.dataset.id === key)?.focus()
  // Ask main to size the pop-up to the content.
  requestAnimationFrame(() => {
    const h = $('.tray-head').offsetHeight + body.scrollHeight + $('.tray-foot').offsetHeight + 2
    api.invoke('mini-action', { act: 'fit', height: h })
  })
}

api.on('mini-state', (s) => {
  applyLook(s)
  if (mode === 'mini') renderMini(s)
  else renderTray(s)
})

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]')
  if (b) api.invoke('mini-action', { act: b.dataset.act, id: b.dataset.id })
  else if (mode === 'mini' && e.target.closest('.mini-body')) api.invoke('mini-action', { act: 'show' })
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && mode === 'tray') window.close()
})

// Dropping links or .torrent files.
let depth = 0
window.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; $('#drop').hidden = false })
window.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; $('#drop').hidden = true } })
window.addEventListener('dragover', (e) => e.preventDefault())
window.addEventListener('drop', (e) => {
  e.preventDefault()
  depth = 0
  $('#drop').hidden = true
  const torrents = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter((p) => /\.torrent$/i.test(p))
  const text = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain')
  const urls = (text || '').split(/\s+/).filter((x) => /^(https?:|ftps?:|magnet:)/i.test(x))
  if (torrents.length || urls.length) api.invoke('mini-drop', { torrents, urls })
})

// Translations: the whole page, including what is drawn later.
api.invoke('i18n').then((r) => window.osdmI18n.start({ ...(r?.dict || {}), __lang: r?.lang })).catch(() => {})
