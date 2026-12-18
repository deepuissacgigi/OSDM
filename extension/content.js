// On every page: a small "Download" button over videos, and magnet / .torrent link capture.
(() => {
  if (window.__osdmVideoButton) return
  window.__osdmVideoButton = true

  let host = null
  let button = null
  let current = null
  let hideTimer = null
  let enabled = false
  let magnets = true

  chrome.runtime.sendMessage({ type: 'page-settings' }, (r) => { enabled = !!r?.video; magnets = r?.magnet !== false })
  chrome.storage.onChanged.addListener((c) => {
    if (c.videoButton) enabled = c.videoButton.newValue !== false
    if (c.magnetCapture) magnets = c.magnetCapture.newValue !== false
  })

  // Alt+click: the user wants the browser itself to download this link.
  // Magnet and .torrent links: let the app ask where to save them.
  document.addEventListener('click', (e) => {
    if (e.button !== 0) return
    if (e.altKey) { chrome.runtime.sendMessage({ type: 'bypass' }); return }
    if (!magnets || e.defaultPrevented) return
    const a = e.target instanceof Element ? e.target.closest('a[href]') : null
    if (!a) return
    const href = a.href || ''
    const isMagnet = /^magnet:\?/i.test(href)
    const isTorrent = /^https?:/i.test(href) && /\.torrent([?#]|$)/i.test(href)
    if (!isMagnet && !isTorrent) return
    e.preventDefault()
    e.stopPropagation()
    chrome.runtime.sendMessage({ type: 'send-magnet', url: href }, (r) => {
      // The app was not reachable and nothing was saved: let the browser handle the link as it would have.
      if (r?.error && r.code !== 'queued') {
        if (isMagnet) location.href = href
        else window.open(href, '_blank')
      }
    })
  }, true)

  function build () {
    host = document.createElement('osdm-video-button')
    host.style.cssText = 'all: initial; position: fixed; z-index: 2147483647; display: none; top: 0; left: 0;'
    const root = host.attachShadow({ mode: 'closed' })
    root.innerHTML = `<style>
      button { all: initial; font: 600 12px "Segoe UI", system-ui, sans-serif; color: #fff; background: rgba(32, 90, 240, .94);
        border-radius: 8px; padding: 6px 10px 6px 8px; display: inline-flex; align-items: center; gap: 6px; cursor: pointer;
        box-shadow: 0 4px 14px rgba(0,0,0,.35); transition: background .15s, transform .15s; }
      button:hover { background: #1f4fe0; transform: translateY(-1px); }
      button.busy { opacity: .75; pointer-events: none; }
      svg { width: 15px; height: 15px; }
    </style>
    <button title="Download this video with Open Source Download Manager">
      <svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14"/></svg>
      <span>Download</span>
    </button>`
    button = root.querySelector('button')
    const label = root.querySelector('span')
    button.addEventListener('mouseenter', () => clearTimeout(hideTimer))
    button.addEventListener('mouseleave', scheduleHide)
    button.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      const src = current?.currentSrc || current?.src || ''
      button.classList.add('busy')
      label.textContent = chrome.i18n.getMessage('sending') || 'Sending…'
      chrome.runtime.sendMessage({ type: 'video-click', src }, (r) => {
        label.textContent = r?.error ? (chrome.i18n.getMessage('failed') || 'Failed') : (chrome.i18n.getMessage('sent') || 'Sent')
        setTimeout(() => { label.textContent = chrome.i18n.getMessage('download') || 'Download'; button.classList.remove('busy') }, 1800)
      })
    })
    document.documentElement.appendChild(host)
  }

  function scheduleHide () {
    clearTimeout(hideTimer)
    hideTimer = setTimeout(() => { if (host) host.style.display = 'none'; current = null }, 900)
  }

  function place (video) {
    const r = video.getBoundingClientRect()
    if (!host) build()
    host.style.top = Math.max(4, r.top + 10) + 'px'
    host.style.left = Math.max(4, r.right - 118) + 'px'
    host.style.display = 'block'
  }

  let pending = false
  document.addEventListener('mousemove', (e) => {
    if (!enabled || pending) return
    pending = true
    requestAnimationFrame(() => {
      pending = false
      // Players usually cover the <video> with their own controls, so hit-test by position.
      let found = null
      for (const v of document.querySelectorAll('video')) {
        const r = v.getBoundingClientRect()
        if (r.width < 200 || r.height < 110) continue
        if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) { found = v; break }
      }
      if (found) {
        clearTimeout(hideTimer)
        current = found
        place(found)
      } else if (current) {
        scheduleHide()
      }
    })
  }, { passive: true })

  addEventListener('scroll', () => { if (current && host?.style.display === 'block') place(current) }, { passive: true, capture: true })
})()
