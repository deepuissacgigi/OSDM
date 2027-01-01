// The Statistics dialog.
import { $, $$, api, esc, fmtBytes, openModal } from './app.js'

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

export async function openStats () {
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
