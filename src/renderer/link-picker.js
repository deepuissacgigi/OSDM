// The "Pick links from a page" dialog.
import { $, $$, api, esc, openModal, state, toast } from './app.js'

// ---- Link picker ----

const GRAB_TYPES = ['Video', 'Music', 'Documents', 'Compressed', 'Programs', 'Images', 'Torrents', 'Other', 'Pages']

export function openGrabber (data) {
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

export function openGrabPrompt () {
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
