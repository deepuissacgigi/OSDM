/* global icon, hydrateIcons */
;(function () {
  const api = window.osdm
  const $ = (id) => document.getElementById(id)
  const size = (b) => {
    if (!(b > 0)) return ''
    const u = ['B', 'KB', 'MB', 'GB', 'TB']
    const n = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)))
    return (b / 1024 ** n).toFixed(n && b / 1024 ** n < 100 ? 1 : 0) + ' ' + u[n]
  }
  const set = (el, text) => { if (el.textContent !== text) el.textContent = text }

  hydrateIcons(document)
  api.invoke('i18n').then((r) => window.osdmI18n.start({ ...(r?.dict || {}), __lang: r?.lang })).catch(() => {})

  api.on('prompt-state', (s) => {
    const card = $('card')
    if (s.leave) { card.classList.remove('in'); return }
    document.documentElement.classList.toggle('dark', !!s.dark)
    if (s.accent) document.documentElement.style.setProperty('--accent', s.accent)
    $('pIcon').innerHTML = icon(s.kind === 'torrent' ? 'cat-Torrents' : s.kind === 'video' ? 'video' : 'file')
    set($('pName'), s.name)
    $('pName').title = s.name
    set($('pMeta'), [s.from, size(s.size)].filter(Boolean).join(' · '))
    set($('pDir'), s.dir || s.folder)
    $('pDir').title = s.dir || s.folder
    $('pDup').hidden = !s.duplicate
    set($('pStart'), window.osdmI18n.t(s.duplicate ? 'Add anyway' : 'Download now'))
    $('pMore').hidden = !s.more
    set($('pMore'), '+' + s.more)
    if (s.enter) {
      // Restart the slide-in even when the previous card has only just left.
      card.classList.remove('in')
      void card.offsetWidth
      card.classList.add('in')
    }
  })

  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]')
    if (b) api.invoke('prompt-action', b.dataset.act)
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') api.invoke('prompt-action', 'dismiss')
  })
})()
