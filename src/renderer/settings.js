// The Settings dialog and its panes.
import { $, $$, api, applyTheme, esc, fmtBytes, look, openAddDialog, openModal, renderStatusBar, setupRssPane, setupRulesPane, setupTorrentPane, state, systemDark, t, toast } from './app.js'

// ---- Settings ----

export function openSettings (tab = 'general') {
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
