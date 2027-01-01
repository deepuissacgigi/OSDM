import {
  app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, Notification, clipboard,
  nativeImage, nativeTheme, powerSaveBlocker, net, systemPreferences, session
} from 'electron'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { DownloadManager, ACTIVE } from './engine/manager.js'
import { IntegrationServer } from './integration.js'
import { Updater } from './updater.js'
import { StateDiffer } from './state-diff.js'
import { ActivityLog } from './activity.js'
import { Companions } from './companions.js'
import { AddPrompt } from './add-prompt.js'
import { hasTarget } from './add-prompt-model.js'
import { draw as drawLogo } from './logo.js'
import { LANGUAGES, resolveLanguage, loadDictionary, translate } from './i18n.js'
import { scanWithDefender, isArchive, extractArchive, systemTar } from './postprocess.js'
import { classifyLinks, fetchPageLinks, cookieHeaderFor } from './grabber.js'
import { httpRequest } from './engine/http-client.js'
import { filenameFromDisposition, filenameFromUrl, isMagnet, isHttpUrl, CATEGORIES, freeSpace } from './engine/util.js'
import { isFtpUrl } from './engine/ftp-download.js'
import crypto from 'node:crypto'
import { RssWatcher } from './rss.js'
import { VpnGuard, listAdapters, makeTorrent } from './torrent-tools.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..', '..')
const ICON = path.join(ROOT, 'build', 'icon.png')
const isDev = process.argv.includes('--dev')

app.setAppUserModelId('org.osdm.app')

// Portable build keeps its data next to the executable.
if (process.env.PORTABLE_EXECUTABLE_DIR) {
  app.setPath('userData', path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'OSDM-data'))
} else {
  // Keep using %APPDATA%\OSDM: the data folder must not follow the display name.
  app.setPath('userData', path.join(app.getPath('appData'), 'OSDM'))
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
}

const dataDir = app.getPath('userData')
fs.mkdirSync(dataDir, { recursive: true })
const logFile = path.join(dataDir, 'osdm.log')

function log (msg) {
  const line = `${new Date().toISOString()} ${msg}\n`
  if (isDev) process.stdout.write(line)
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 5 * 1024 * 1024) fs.renameSync(logFile, logFile + '.1')
    fs.appendFileSync(logFile, line)
  } catch { /* ignore */ }
}

process.on('uncaughtException', (err) => log('uncaught: ' + (err.stack || err.message)))
process.on('unhandledRejection', (err) => log('unhandled rejection: ' + (err?.stack || err)))

let win = null
let tray = null
let quitting = false
let sleepBlocker = null
let integration = null
let updater = null
let lastClipboard = ''
const pendingPrompts = []

const manager = new DownloadManager({
  dataDir,
  defaultDownloadDir: path.join(app.getPath('downloads'), 'OSDM'),
  log,
  trash: (p) => shell.trashItem(p)
})
manager.load()

// ---------------- window ----------------

function themeColors () {
  const dark = manager.settings.theme === 'dark' || (manager.settings.theme === 'system' && nativeTheme.shouldUseDarkColors)
  const see = material() !== 'none'
  return dark
    ? { color: see ? '#00000000' : '#14161b', symbolColor: '#e6e8ee', bg: see ? '#00000000' : '#14161b' }
    : { color: see ? '#00000000' : '#f4f5f8', symbolColor: '#1d2129', bg: see ? '#00000000' : '#f4f5f8' }
}

// ---------------- Windows 11 look ----------------

/** Mica/acrylic need Windows 11 22H2 (build 22621) or newer. */
const supportsMaterial = process.platform === 'win32' && Number(os.release().split('.')[2] || 0) >= 22621

/** The window background to use: 'mica', 'acrylic' or 'none'. */
function material () {
  if (!supportsMaterial) return 'none'
  const m = manager.settings.windowEffect || 'mica'
  return ['mica', 'acrylic', 'none'].includes(m) ? m : 'mica'
}

/** Accent colour as #rrggbb: the user's pick or Windows' own. */
function accentColor () {
  const a = manager.settings.accentColor || 'system'
  if (/^#[0-9a-f]{6}$/i.test(a)) return a
  try {
    const sys = systemPreferences.getAccentColor?.()
    if (sys && /^[0-9a-f]{6,8}$/i.test(sys)) return '#' + sys.slice(0, 6)
  } catch { /* not available */ }
  return '#2f6bff'
}

// ---------------- language ----------------

const LOCALES_DIR = path.join(ROOT, 'src', 'locales')
let uiLang = 'en'
let uiDict = {}
function loadLanguage () {
  uiLang = resolveLanguage(manager.settings.language, app.getLocale())
  uiDict = loadDictionary(LOCALES_DIR, uiLang)
}
const tr = (s) => translate(uiDict, s)

let companions = null
function getCompanions () {
  if (!companions) {
    companions = new Companions({
      manager,
      root: ROOT,
      icon: ICON,
      showWindow,
      promptAdd,
      log,
      t: tr,
      colors: () => {
        const dark = manager.settings.theme === 'dark' || (manager.settings.theme === 'system' && nativeTheme.shouldUseDarkColors)
        return { dark, solid: dark ? '#1b1e25' : '#ffffff', accent: accentColor() }
      }
    })
  }
  return companions
}

function lookInfo () {
  return { material: material(), supportsMaterial, accent: accentColor() }
}

/** Re-apply theme, window material and accent after a settings change. */
function applyLook () {
  const t = manager.settings.theme || 'system'
  nativeTheme.themeSource = ['light', 'dark'].includes(t) ? t : 'system'
  if (!win || win.isDestroyed()) return
  const c = themeColors()
  try { win.setBackgroundMaterial(material()) } catch { /* older Windows */ }
  win.setBackgroundColor(c.bg)
  win.setTitleBarOverlay({ color: c.color, symbolColor: c.symbolColor })
  send('look', lookInfo())
}

function createWindow (show = true) {
  const b = manager.settings.windowBounds || {}
  const colors = themeColors()
  win = new BrowserWindow({
    width: b.width || 1180,
    height: b.height || 720,
    x: b.x,
    y: b.y,
    minWidth: 820,
    minHeight: 500,
    show: false,
    icon: ICON,
    backgroundColor: colors.bg,
    backgroundMaterial: material(),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: colors.color, symbolColor: colors.symbolColor, height: 40 },
    webPreferences: {
      preload: path.join(ROOT, 'src', 'preload', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  })
  if (b.maximized) win.maximize()
  win.loadFile(path.join(ROOT, 'src', 'renderer', 'index.html'))
  win.once('ready-to-show', () => { if (show) win.show() })
  win.on('show', () => getCompanions().thumbar(win))
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.webContents.on('did-finish-load', () => {
    while (pendingPrompts.length) {
      const [channel, data] = pendingPrompts.shift()
      win.webContents.send(channel, data)
    }
  })
  const saveBounds = () => {
    if (!win || win.isMinimized()) return
    manager.settings.windowBounds = { ...(win.isMaximized() ? manager.settings.windowBounds : win.getBounds()), maximized: win.isMaximized() }
  }
  win.on('resize', saveBounds)
  win.on('move', saveBounds)
  win.on('close', (e) => {
    saveBounds()
    manager.saveSettings().catch(() => {})
    if (!quitting && manager.settings.closeToTray) {
      e.preventDefault()
      win.hide()
    }
  })
  win.on('closed', () => { win = null })
  const resync = () => { differ.reset(); manager.emitState(true) }
  win.on('show', resync)
  win.on('restore', resync)
}

function showWindow () {
  if (!win) createWindow()
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function send (channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
}

nativeTheme.on('updated', () => {
  if (win && manager.settings.theme === 'system') {
    const c = themeColors()
    win.setTitleBarOverlay({ color: c.color, symbolColor: c.symbolColor })
    send('theme', nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
  }
})
systemPreferences.on?.('accent-color-changed', () => send('look', lookInfo()))

// ---------------- tray ----------------

// The tray icon plays a short "arrow arrives" loop while downloads are running.
const TRAY_FRAMES = 16
const TRAY_INTERVAL = 80
let trayFrames = null
let trayTimer = null
let trayFrame = 0

function logoFrames () {
  if (!trayFrames) {
    trayFrames = []
    const size = 32
    for (let n = 0; n < TRAY_FRAMES; n++) {
      const rgba = drawLogo(size, n / (TRAY_FRAMES - 1))
      const bgra = Buffer.alloc(rgba.length) // Windows wants BGRA
      for (let i = 0; i < rgba.length; i += 4) { bgra[i] = rgba[i + 2]; bgra[i + 1] = rgba[i + 1]; bgra[i + 2] = rgba[i]; bgra[i + 3] = rgba[i + 3] }
      trayFrames.push(nativeImage.createFromBitmap(bgra, { width: size, height: size, scaleFactor: 2 }))
    }
  }
  return trayFrames
}

function setTrayAnimation (on) {
  if (!tray) return
  if (on && !trayTimer) {
    const frames = logoFrames()
    trayTimer = setInterval(() => {
      if (!tray || tray.isDestroyed()) return
      trayFrame = (trayFrame + 1) % frames.length
      tray.setImage(frames[trayFrame])
    }, TRAY_INTERVAL)
  } else if (!on && trayTimer) {
    clearInterval(trayTimer)
    trayTimer = null
    trayFrame = 0
    if (!tray.isDestroyed()) tray.setImage(trayIdleImage())
  }
}

const trayIdleImage = () => nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 })

function createTray () {
  tray = new Tray(trayIdleImage())
  tray.setToolTip('Open Source Download Manager')
  tray.on('click', () => (manager.settings.trayClick === 'window' ? showWindow() : getCompanions().togglePopup(tray)))
  tray.on('double-click', showWindow)
  updateTrayMenu()
}

function updateTrayMenu () {
  if (!tray) return
  const s = manager.settings
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: tr('Open') + ' Open Source Download Manager', click: showWindow },
    { label: tr('Add URL…'), click: () => { showWindow(); send('prompt-add', {}) } },
    { label: tr('Mini window'), type: 'checkbox', checked: !!s.miniOpen, click: (mi) => getCompanions().toggleMini(mi.checked) },
    { type: 'separator' },
    { label: tr('Resume all'), click: () => manager.resumeAll() },
    { label: tr('Pause all'), click: () => manager.pauseAll() },
    { label: tr('Alternative speed limit'), type: 'checkbox', checked: !!s.altSpeedActive, click: (mi) => manager.updateSettings({ altSpeedActive: mi.checked }).then(updateTrayMenu) },
    { label: tr('Watch clipboard'), type: 'checkbox', checked: !!s.clipboardMonitor, click: (mi) => manager.updateSettings({ clipboardMonitor: mi.checked }) },
    { type: 'separator' },
    { label: tr('Quit'), click: () => { quitting = true; app.quit() } }
  ]))
}

function fmtSpeed (b) {
  if (!b) return '0 B/s'
  const u = ['B/s', 'KB/s', 'MB/s', 'GB/s']
  let i = 0
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++ }
  return `${b.toFixed(i ? 1 : 0)} ${u[i]}`
}

// ---------------- notifications ----------------

function notify (title, body, onClick) {
  if (!manager.settings.notifications || !Notification.isSupported()) return
  const n = new Notification({ title, body, icon: ICON, silent: false })
  if (onClick) n.on('click', onClick)
  n.show()
}

const rssWatcher = new RssWatcher({
  manager,
  log: (m) => log(m),
  onAdded: (feed, it) => activity.add('added', { id: '', filename: it.title, url: it.link }, 'from feed ' + (feed.name || feed.url))
})
const vpnGuard = new VpnGuard({
  manager,
  log: (m) => log(m),
  onChange: (blocked, n) => {
    if (Notification.isSupported()) new Notification({ title: 'Open Source Download Manager', body: blocked ? `VPN disconnected: paused ${n} torrent(s)` : `VPN is back: resumed ${n} torrent(s)` }).show()
  }
})

/** Optional user command run when a torrent finishes (setting "torrentScript"). */
function runAfterTorrent (item) {
  const cmd = String(manager.settings.torrentScript || '').trim()
  if (!cmd || item.type !== 'torrent' || !item.path) return
  execFile(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmd], {
    windowsHide: true,
    timeout: 5 * 60 * 1000,
    env: { ...process.env, OSDM_PATH: item.path, OSDM_NAME: item.filename || '', OSDM_HASH: item.infoHash || '', OSDM_SIZE: String(item.size || 0) }
  }, (err) => { if (err) log('torrent script failed: ' + err.message) })
}

const activity = new ActivityLog(path.join(dataDir, 'activity.json'))
activity.load()
activity.onEntry((e) => send('activity', e))
manager.on('activity', (kind, item, text) => activity.add(kind, item, text))

manager.on('item-done', async (item) => {
  if (item._notifiedDone) return
  item._notifiedDone = true
  runAfterTorrent(item)
  activity.add('done', item, item.size > 0 ? fmtSpeed(item.size).replace('/s', '') : '')
  getCompanions().updateJumpList()
  const target = item.path && fs.existsSync(item.path) ? item.path : null
  if (target && manager.settings.defenderScan) {
    item.scan = 'scanning'
    manager.markDirty()
    const r = await scanWithDefender(target)
    item.scan = r.result
    item.scanDetail = r.detail
    manager.markDirty()
    manager.emitState(true)
    log(`defender scan ${item.filename}: ${r.result} ${r.detail}`)
    activity.add(r.result === 'threat' ? 'threat' : 'scan', item, { clean: 'No threats found', threat: r.detail || 'Threat found', unavailable: 'Microsoft Defender is not available', failed: 'Scan failed' }[r.result] || r.result)
    if (r.result === 'threat') {
      notify(tr('Threat found in download'), `${item.filename}\n${r.detail}. Microsoft Defender has handled it.`, showWindow)
      return
    }
  }
  let opened = target
  if (target && manager.settings.autoExtract && isArchive(target)) {
    const dir = await runExtract(item, manager.settings.extractDeleteArchive)
    if (dir) opened = dir
  }
  notify(tr('Download complete'), item.filename || item.url, () => {
    if (opened && fs.existsSync(opened)) shell.showItemInFolder(opened)
    else showWindow()
  })
  if (item.openWhenDone && opened && fs.existsSync(opened)) shell.openPath(opened)
})

/** Unpack a finished archive; returns the folder or null. */
async function runExtract (item, deleteArchive) {
  if (!item.path || !fs.existsSync(item.path)) return null
  item.extract = 'extracting'
  item.extractDetail = null
  manager.markDirty()
  manager.emitState(true)
  try {
    const { dir } = await extractArchive(item.path, { deleteArchive })
    item.extract = 'done'
    item.extractedTo = dir
    item.extractDetail = `Extracted to ${dir}`
    log(`extracted ${item.filename} -> ${dir}`)
    activity.add('extracted', item, dir)
    return dir
  } catch (err) {
    item.extract = 'failed'
    item.extractDetail = err.message
    log(`extract ${item.filename} failed: ${err.message}`)
    activity.add('extract-failed', item, err.message)
    notify(tr('Could not extract'), `${item.filename}\n${err.message}`, showWindow)
    return null
  } finally {
    manager.markDirty()
    manager.emitState(true)
  }
}

manager.on('item-failed', (item) => {
  notify(tr('Download failed'), `${item.filename || item.url}\n${item.error || ''}`, showWindow)
})

manager.on('select-files', (payload) => {
  send('select-files', payload)
  if (win && !win.isVisible()) showWindow()
  else if (win) win.flashFrame(true)
})

manager.on('queue-finished', () => {
  const action = manager.settings.afterQueue
  if (!action || action === 'none') return
  log('queue finished, running action: ' + action)
  manager.updateSettings({ afterQueue: 'none' }) // one-shot, like other download managers
  if (action === 'quit') { quitting = true; app.quit() }
  if (action === 'shutdown') {
    notify('All downloads finished', 'Windows will shut down in 60 seconds. Run "shutdown /a" to cancel.')
    execFile('shutdown', ['/s', '/t', '60', '/c', 'Open Source Download Manager: all downloads finished'], { windowsHide: true })
  }
  if (action === 'sleep') {
    execFile('powershell', ['-NoProfile', '-Command', "Add-Type -Assembly System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false)"], { windowsHide: true })
  }
  if (action === 'hibernate') execFile('shutdown', ['/h'], { windowsHide: true })
})

const differ = new StateDiffer()
let speedHistory = []

function windowVisible () {
  return win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()
}

manager.on('state', (state) => {
  speedHistory.push([state.totals.down, state.totals.up])
  if (speedHistory.length > 240) speedHistory = speedHistory.slice(-240)
  // Nothing is drawn while the window is hidden or minimized: skip the work
  // and send a full list when it comes back.
  if (windowVisible()) {
    const msg = differ.diff(state.items, state.totals)
    if (msg) send('state', msg)
  } else differ.reset()
  const { down, up, active, progress } = state.totals
  if (win) {
    if (active > 0 && progress >= 0) win.setProgressBar(progress)
    else if (active > 0) win.setProgressBar(2, { mode: 'indeterminate' })
    else win.setProgressBar(-1)
  }
  companions?.update()
  if (tray) tray.setToolTip(active ? `Open Source Download Manager — ${active} active\n↓ ${fmtSpeed(down)}  ↑ ${fmtSpeed(up)}` : 'Open Source Download Manager')
  const busy = active > 0
  setTrayAnimation(busy && manager.settings.trayAnimation !== false)
  if (busy && manager.settings.preventSleep && sleepBlocker === null) sleepBlocker = powerSaveBlocker.start('prevent-app-suspension')
  if ((!busy || !manager.settings.preventSleep) && sleepBlocker !== null) { powerSaveBlocker.stop(sleepBlocker); sleepBlocker = null }
})

manager.on('settings', (s) => {
  send('settings', s)
  updateTrayMenu()
  if (win) {
    const c = themeColors()
    win.setTitleBarOverlay({ color: c.color, symbolColor: c.symbolColor })
  }
})

// ---------------- external adds (browser, clipboard, argv) ----------------

async function externalAdd (req) {
  // (req may be rewritten below)
  const s = manager.settings
  if (req.source === 'browser' && s.browserMinSize > 0 && req.fileSize > 0 && req.fileSize < s.browserMinSize) {
    return { skipped: true }
  }
  if (req.grab) {
    promptGrab({
      links: classifyLinks(req.links?.length ? req.links : req.urls),
      referer: req.referer,
      title: req.title,
      cookieJar: req.cookieJar,
      userAgent: req.userAgent
    })
    return { prompted: true }
  }
  // "Send to" choices from the extension: a category becomes its folder.
  if (req.category) {
    const cat = req.category === 'Torrents' || CATEGORIES[req.category] || req.category === 'Other' ? req.category : null
    if (cat) req = { ...req, dir: path.join(s.downloadDir, cat) }
  }
  const showDialog = req.confirm ? true : req.source === 'browser' ? s.browserShowDialog : true
  if (showDialog && !req.direct) {
    promptAdd(req)
    return { prompted: true }
  }
  return manager.add({ ...req, headers: req.userAgent ? { 'User-Agent': req.userAgent } : null })
}

/** Queue links chosen in the picker; each site gets only its own cookies. */
function addPicked ({ urls, referer, cookieJar, userAgent, dir, start }) {
  const byHost = new Map()
  for (const u of urls || []) {
    let key = ''
    try { key = new URL(u).hostname } catch { /* magnet */ }
    if (!byHost.has(key)) byHost.set(key, [])
    byHost.get(key).push(u)
  }
  const result = { added: [], duplicates: [] }
  for (const list of byHost.values()) {
    const r = manager.add({
      urls: list,
      referer: referer || null,
      cookies: cookieHeaderFor(cookieJar, list[0]),
      headers: userAgent ? { 'User-Agent': userAgent } : null,
      dir: dir || null,
      start: start || 'now'
    })
    result.added.push(...r.added)
    result.duplicates.push(...r.duplicates)
  }
  return result
}

// ---------------- browser pairing and live list ----------------

let pairing = null
let pairBlockedUntil = 0

/** Ask the user, in the app, whether a browser extension may connect. Resolves with the token or null. */
function askToPair (origin) {
  if (pairing) return pairing
  if (Date.now() < pairBlockedUntil) return Promise.resolve(null)
  pairing = (async () => {
    try {
      showWindow()
      const r = await dialog.showMessageBox(win, {
        type: 'question',
        buttons: ['Allow', 'Deny'],
        defaultId: 1,
        cancelId: 1,
        title: 'Open Source Download Manager',
        message: 'Allow a browser extension to send downloads to this app?',
        detail: 'Only allow this if you just installed or used the Open Source Download Manager extension.\n\n' + String(origin).slice(0, 80)
      })
      if (r.response !== 0) { pairBlockedUntil = Date.now() + 60 * 1000; return null }
      return manager.settings.browserToken
    } finally { pairing = null }
  })()
  return pairing
}

function browserList () {
  const snap = manager.snapshot()
  const live = snap.filter((i) => ['downloading', 'connecting', 'queued', 'paused', 'seeding', 'awaiting-selection', 'error'].includes(i.status))
  const done = snap.filter((i) => i.status === 'completed').sort((a, b) => (b.completedAt || 0) - (a.completedAt || 0)).slice(0, 5)
  const pick = (i) => ({ id: i.id, name: i.filename, status: i.status, size: i.size, downloaded: i.downloaded, speed: i.speed, eta: i.eta, type: i.type, error: i.error })
  const t = manager.totals()
  return { items: [...live.slice(0, 30), ...done].map(pick), totals: { down: t.down, up: t.up, active: t.active } }
}

function browserAction (action, id) {
  if (action === 'pause-all') { manager.pauseAll(); return true }
  if (action === 'resume-all') { manager.resumeAll(); return true }
  const item = id ? manager.get(id) : null
  if (!item) return false
  if (action === 'pause') manager.pause([id])
  else if (action === 'resume') manager.resume([id])
  else if (action === 'open-folder') {
    if (item.path && fs.existsSync(item.path)) shell.showItemInFolder(item.path)
    else shell.openPath(item.dir || manager.settings.downloadDir)
  } else return false
  return true
}

let addPrompt = null

/** Ask about a new download with the card at the bottom-left; an empty request opens the full dialog. */
function promptAdd (data) {
  if (!hasTarget(data)) return openAddDialog(data)
  addPrompt ||= new AddPrompt({ root: ROOT, icon: ICON, colors: () => ({ dark: nativeTheme.shouldUseDarkColors, accent: accentColor() }), manager, probe: probeUrl, openFull: openAddDialog, log })
  addPrompt.show(data)
}

/** The Add download dialog in the main window. */
function openAddDialog (data) {
  showWindow()
  if (win.webContents.isLoading()) pendingPrompts.push(['prompt-add', data])
  else send('prompt-add', data)
}

/** Open the link picker with links sent from the browser. */
function promptGrab (data) {
  showWindow()
  if (win.webContents.isLoading()) pendingPrompts.push(['prompt-grab', data])
  else send('prompt-grab', data)
}

function handleArgs (argv) {
  const items = argv.slice(1).filter((a, n, all) => !a.startsWith('--') && a !== '.' && all[n - 1] !== '--reveal')
  for (const a of items) {
    if (isMagnet(a)) promptAdd({ urls: [a], source: 'shell' })
    else if (/^osdm:/i.test(a)) {
      let target = ''
      try { target = decodeURIComponent(a.replace(/^osdm:(\/\/)?/i, '').replace(/^add\/?\?url=/i, '')) } catch { continue }
      if (isHttpUrl(target) || isFtpUrl(target) || isMagnet(target)) promptAdd({ urls: [target], source: 'shell' })
    } else if (/\.torrent$/i.test(a) && fs.existsSync(a)) promptAdd({ torrentPath: a, source: 'shell' })
    else if (isHttpUrl(a) || isFtpUrl(a)) promptAdd({ urls: [a], source: 'shell' })
  }
}

// ---------------- clipboard monitor ----------------

const DL_EXT = new Set([...Object.values(CATEGORIES).flat().filter((e) => !['html', 'json', 'xml', 'md', 'txt', 'svg', 'csv'].includes(e)), 'torrent'])

function looksDownloadable (text) {
  if (isMagnet(text)) return true
  if (!(isHttpUrl(text) || isFtpUrl(text)) || /\s/.test(text)) return false
  try {
    const u = new URL(text)
    const ext = path.extname(u.pathname).slice(1).toLowerCase()
    return DL_EXT.has(ext)
  } catch { return false }
}

function pollClipboard () {
  if (!manager.settings.clipboardMonitor) return
  let text = ''
  try { text = clipboard.readText().trim() } catch { return }
  if (!text || text === lastClipboard || text.length > 4000) return
  lastClipboard = text
  if (!looksDownloadable(text)) return
  const name = isMagnet(text) ? 'Magnet link' : (filenameFromUrl(text) || text)
  notify('Link copied', `Click to download ${name}`, () => promptAdd({ urls: [text], source: 'clipboard' }))
}

// ---------------- video tools upkeep ----------------

const mediaBusy = () => [...manager.tasks.values()].some((t) => t.item.type === 'media')

/** Keep the app's own yt-dlp current: sites change often and old versions stop working. */
async function maybeUpdateYtdlp () {
  const s = manager.settings
  if (!s.autoUpdateYtdlp || !manager.mediaTools.ytdlpManaged || mediaBusy()) return
  if (Date.now() - (s.ytdlpCheckedAt || 0) < 24 * 3600 * 1000) return
  try {
    const v = await manager.mediaTools.updateYtdlp()
    s.ytdlpCheckedAt = Date.now()
    await manager.saveSettings()
    if (v) log(`yt-dlp updated to ${v}`)
  } catch (err) {
    log('yt-dlp update check failed: ' + err.message)
  }
}

// ---------------- thumbnails ----------------

const thumbCache = new Map() // key -> data URL (or '' when there is none)

/** Small preview of a download: Windows' own thumbnail of the file, else the video's poster image. */
async function thumbnailFor (id, size = 96) {
  const item = manager.get(id)
  if (!item) return null
  const file = item.path && fs.existsSync(item.path) && fs.statSync(item.path).isFile() ? item.path : null
  if (file && (item.status === 'completed' || item.status === 'seeding')) {
    const key = `${file}|${fs.statSync(file).mtimeMs}|${size}`
    if (!thumbCache.has(key)) {
      let url = ''
      try {
        const img = await nativeImage.createThumbnailFromPath(file, { width: size, height: size })
        if (!img.isEmpty()) url = img.toDataURL()
      } catch { /* no shell thumbnail for this type */ }
      thumbCache.set(key, url)
    }
    if (thumbCache.get(key)) return thumbCache.get(key)
  }
  if (item.thumbnail && /^https:\/\//.test(item.thumbnail)) {
    const key = item.thumbnail
    if (!thumbCache.has(key)) {
      let url = ''
      try {
        const { res } = await httpRequest(item.thumbnail, { timeout: 10000 })
        const type = String(res.headers['content-type'] || '')
        if (res.statusCode === 200 && /^image\/(jpeg|png|webp|gif)/.test(type)) {
          const chunks = []
          let n = 0
          for await (const c of res) { n += c.length; if (n > 3 * 1024 * 1024) break; chunks.push(c) }
          const img = nativeImage.createFromBuffer(Buffer.concat(chunks))
          if (!img.isEmpty()) url = img.resize({ width: size * 2, quality: 'good' }).toDataURL()
        } else res.resume()
      } catch { /* offline */ }
      thumbCache.set(key, url)
    }
    return thumbCache.get(key) || null
  }
  return null
}

// ---------------- IPC ----------------

function registerIpc () {
  // Only the app's own pages (src/renderer/*.html) may call into the main process.
  const OWN_PAGE = /^file:\/\/\/.+\/src\/renderer\/[\w.-]+\.html(#.*)?$/i
  const h = (channel, fn) => ipcMain.handle(channel, (e, ...args) => {
    if (!OWN_PAGE.test(e.senderFrame?.url || '')) throw new Error('Blocked: unknown sender')
    return fn(...args)
  })

  h('init', () => ({
    items: manager.snapshot(),
    totals: manager.totals(),
    settings: manager.settings,
    version: app.getVersion(),
    dark: nativeTheme.shouldUseDarkColors,
    dataDir,
    extensionDir: app.isPackaged ? path.join(process.resourcesPath, 'extension') : path.join(ROOT, 'extension'),
    integrationOk: !!integration?.server?.listening,
    speedHistory,
    look: lookInfo()
  }))
  h('add', (opts) => manager.add(opts))
  h('grab-page', (url) => fetchPageLinks(url, {
    proxy: manager.settings.proxyEnabled ? manager.settings.proxy : null,
    userAgent: manager.settings.userAgent || null
  }))
  h('grab-add', (opts) => addPicked(opts))
  h('i18n', () => ({ lang: uiLang, languages: LANGUAGES, dict: uiDict }))
  h('mini-action', (a) => getCompanions().action(a))
  h('prompt-action', (a) => addPrompt?.action(String(a)))
  h('mini-window', (open) => getCompanions().toggleMini(open))
  h('mini-drop', async ({ torrents = [], urls = [] } = {}) => {
    for (const p of torrents) if (/\.torrent$/i.test(p) && fs.existsSync(p)) await manager.add({ torrentPath: p, start: 'now' })
    const list = urls.filter((u) => isHttpUrl(u) || isFtpUrl(u) || isMagnet(u))
    if (list.length) promptAdd({ urls: list, source: 'mini' })
  })
  h('activity', () => activity.list())
  h('activity-clear', () => activity.clear())
  h('thumb', (id, size) => thumbnailFor(id, Math.min(256, Number(size) || 96)))
  h('stats', () => manager.stats.summary())
  h('stats-reset', async () => { manager.stats.reset(); await manager.stats.save(); return manager.stats.summary() })
  h('extract', async (id) => {
    const item = manager.get(id)
    if (!item || !isArchive(item.path)) return 'Not an archive'
    const dir = await runExtract(item, false)
    if (dir) shell.openPath(dir)
    return dir ? null : item.extractDetail
  })
  h('pause', (ids) => manager.pause(ids))
  h('resume', (ids) => manager.resume(ids))
  h('pause-all', () => manager.pauseAll())
  h('resume-all', () => manager.resumeAll())
  h('remove', (ids, deleteFiles) => manager.remove(ids, deleteFiles))
  h('redownload', (id) => manager.redownload(id))
  h('refresh-url', (id, url) => manager.refreshUrl(id, url))
  h('details', (id) => manager.details(id))
  h('select-files', (id, indexes) => manager.selectFiles(id, indexes))
  h('item-options', (id, patch) => manager.setItemOptions(id, patch))
  h('torrent-open-file', async (id, index) => {
    const item = manager.get(id)
    const f = item?.files?.[index]
    if (!item || item.type !== 'torrent' || !f || !item.path) return 'Not found'
    const target = item.files.length === 1 ? item.path : path.join(item.path, f.path)
    const base = path.resolve(item.path)
    if (path.resolve(target) !== base && !path.resolve(target).startsWith(base + path.sep)) return 'Not found'
    if (!fs.existsSync(target)) return 'The file has not been written yet'
    return (await shell.openPath(target)) || null
  })
  h('browser-reset-token', async () => {
    await manager.updateSettings({ browserToken: crypto.randomBytes(24).toString('hex') })
    pairBlockedUntil = 0
    return true
  })
  h('file-priority', (id, index, priority) => manager.setFilePriority(id, index, priority))
  h('ban-peer', (id, address) => manager.banPeer(id, address))
  h('torrent-net', () => ({
    started: manager.torrentClient.started,
    port: manager.torrentClient._client?.torrentPort || manager.settings.torrentPort || 0,
    upnp: manager.settings.torrentUpnp !== false,
    adapters: listAdapters(),
    vpnBlocked: vpnGuard.blocked,
    uploadSpeed: manager.torrentClient.uploadSpeed
  }))
  h('rss-check', async (id) => rssWatcher.check(id || null))
  h('create-torrent', async (opts) => {
    const pick = await dialog.showOpenDialog(win, { properties: [opts?.folder ? 'openDirectory' : 'openFile'], title: opts?.folder ? 'Choose the folder to share' : 'Choose the file to share' })
    if (pick.canceled || !pick.filePaths[0]) return { canceled: true }
    const source = pick.filePaths[0]
    const trackers = String(opts?.trackers || '').split(/[\s,]+/).filter((t) => /^(udp|https?|wss?):\/\//i.test(t))
    const buf = await makeTorrent(source, { trackers, isPrivate: !!opts?.isPrivate, comment: opts?.comment || '' })
    const save = await dialog.showSaveDialog(win, { defaultPath: path.join(path.dirname(source), path.basename(source) + '.torrent'), filters: [{ name: 'Torrent', extensions: ['torrent'] }] })
    if (save.canceled || !save.filePath) return { canceled: true }
    await fs.promises.writeFile(save.filePath, buf)
    let added = false
    if (opts?.seed) {
      const r = manager.add({ torrentPath: save.filePath, dir: path.dirname(source), start: 'now', autoSelectFiles: true })
      added = r.added.length > 0
    }
    return { file: save.filePath, seeding: added }
  })
  h('relocate', (ids, dir) => manager.relocate(ids, dir))
  h('move-to', (ids, targetId, after) => manager.moveTo(ids, targetId, after))
  h('rename', (id, name) => manager.rename(id, name))
  h('move', (ids, dir) => manager.move(ids, dir))
  h('schedule', (ids, on) => manager.setScheduled(ids, on))
  h('clear-completed', () => manager.clearCompleted())
  h('settings', async (patch) => {
    const before = manager.settings
    const s = await manager.updateSettings(patch)
    if ('startWithWindows' in patch) applyLoginItem()
    if ('theme' in patch || 'windowEffect' in patch || 'accentColor' in patch) applyLook()
    if ('miniOpen' in patch) getCompanions().toggleMini(!!patch.miniOpen)
    if ('language' in patch && resolveLanguage(patch.language, app.getLocale()) !== uiLang) {
      loadLanguage()
      updateTrayMenu()
      getCompanions().updateJumpList()
      // Windows pick up the new language when they reload.
      setTimeout(() => { for (const w of BrowserWindow.getAllWindows()) w.webContents.reload() }, 150)
    }
    if ('browserPort' in patch && patch.browserPort !== before.browserPort) await integration.restart(s.browserPort)
    if ('browserIntegration' in patch) {
      if (s.browserIntegration && !integration.server) await integration.start()
      if (!s.browserIntegration) integration.stop()
    }
    return s
  })
  h('open-file', (id) => {
    const item = manager.get(id)
    if (item?.path && fs.existsSync(item.path)) return shell.openPath(item.path)
    return 'File not found'
  })
  h('open-folder', (id) => {
    const item = manager.get(id)
    if (item?.path && fs.existsSync(item.path)) shell.showItemInFolder(item.path)
    else if (item?.tempPath && fs.existsSync(item.tempPath)) shell.showItemInFolder(item.tempPath)
    else shell.openPath(item?.dir || manager.settings.downloadDir)
  })
  h('open-external', (url) => { if (/^https?:\/\//.test(url)) shell.openExternal(url) })
  h('copy', (text) => clipboard.writeText(String(text)))
  h('read-clipboard', () => clipboard.readText())
  h('choose-folder', async (current) => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: current || manager.settings.downloadDir })
    return r.canceled ? null : r.filePaths[0]
  })
  h('choose-file', async (filters) => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'], filters })
    return r.canceled ? [] : r.filePaths
  })
  h('probe', (url) => probeUrl(url))
  h('media-status', async () => ({
    ytdlp: manager.mediaTools.ytdlp,
    ffmpeg: manager.mediaTools.ffmpeg,
    version: await manager.mediaTools.version(),
    managed: manager.mediaTools.ytdlpManaged,
    ffmpegManaged: manager.mediaTools.ffmpegManaged
  }))
  h('media-install-ffmpeg', async () => {
    if (mediaBusy()) throw new Error('Wait for video downloads to finish first')
    await manager.mediaTools.installFfmpeg((got, total) => send('media-install-progress', { got, total, what: 'ffmpeg' }), systemTar())
    return manager.mediaTools.ffmpeg
  })
  h('media-install', async () => {
    if (mediaBusy()) throw new Error('Wait for video downloads to finish first')
    await manager.mediaTools.installYtdlp((got, total) => send('media-install-progress', { got, total }))
    return { ytdlp: manager.mediaTools.ytdlp, version: await manager.mediaTools.version() }
  })
  h('media-probe', (url) => manager.mediaTools.probe(url))
  h('export-list', async () => {
    const r = await dialog.showSaveDialog(win, { defaultPath: 'osdm-links.txt', filters: [{ name: 'Text', extensions: ['txt'] }] })
    if (r.canceled) return false
    await fs.promises.writeFile(r.filePath, manager.items.map((i) => i.url || i.magnet).filter(Boolean).join('\r\n'))
    return true
  })
  h('import-list', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Text', extensions: ['txt', 'lst'] }] })
    if (r.canceled) return null
    return fs.promises.readFile(r.filePaths[0], 'utf8')
  })
  h('open-log', () => shell.openPath(logFile))
  h('open-data-dir', () => shell.openPath(dataDir))
  h('quit', () => { quitting = true; app.quit() })
  h('free-space', async () => {
    // The download folder may not exist yet: measure its nearest existing parent.
    let dir = manager.settings.downloadDir
    while (dir && !fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir)
    return freeSpace(dir)
  })
  h('update-status', () => updater?.status)
  h('update-check', () => updater?.check(true))
  h('update-download', () => updater?.download())
  h('update-install', () => { quitting = true; updater?.install() })
  h('open-releases', () => shell.openExternal(updater.releasesUrl))
  h('show-extension-folder', () => shell.openPath(app.isPackaged ? path.join(process.resourcesPath, 'extension') : path.join(ROOT, 'extension')))
}

/** Quick HEAD-like probe so the add dialog can show name and size. */
async function probeUrl (url) {
  if (!isHttpUrl(url)) return null
  const s = manager.settings
  try {
    const { req, res, url: finalUrl } = await httpRequest(url, {
      headers: { Range: 'bytes=0-0' },
      timeout: 10000,
      proxy: s.proxyEnabled ? s.proxy : null,
      insecure: s.allowInsecure
    })
    req.destroy()
    if (res.statusCode >= 400) return { error: `HTTP ${res.statusCode}` }
    let size = -1
    const cr = res.headers['content-range']
    if (res.statusCode === 206 && cr) size = Number(/\/(\d+)/.exec(cr)?.[1] ?? -1)
    else if (res.headers['content-length']) size = Number(res.headers['content-length'])
    return {
      filename: filenameFromDisposition(res.headers['content-disposition']) || filenameFromUrl(finalUrl),
      size,
      resumable: res.statusCode === 206,
      mime: res.headers['content-type'] || null
    }
  } catch (err) {
    return { error: err.message }
  }
}

function applyLoginItem () {
  if (!app.isPackaged) return
  app.setLoginItemSettings({ openAtLogin: !!manager.settings.startWithWindows, args: ['--hidden'] })
}

// ---------------- app lifecycle ----------------

app.on('second-instance', (_e, argv) => {
  // Jump list entries (pause all, mini window, ...) do not need the main window.
  if (!getCompanions().handleFlags(argv)) showWindow()
  handleArgs(argv)
})

app.on('open-url', (e, url) => { e.preventDefault(); handleArgs(['', url]) })

app.whenReady().then(async () => {
  if (app.isPackaged) {
    app.setAsDefaultProtocolClient('magnet')
    app.setAsDefaultProtocolClient('osdm')
  }
  Menu.setApplicationMenu(null)
  loadLanguage()
  registerIpc()
  const hidden = process.argv.includes('--hidden') || manager.settings.startMinimized
  applyLook() // sets the theme source before the window exists
  createWindow(!hidden)
  createTray()
  manager.startLoops()
  updater = new Updater({ settings: () => manager.settings, send, log, notify })
  updater.start()

  if (!manager.settings.browserToken) await manager.updateSettings({ browserToken: crypto.randomBytes(24).toString('hex') })
  integration = new IntegrationServer({
    port: manager.settings.browserPort || 17788,
    version: app.getVersion(),
    onAdd: externalAdd,
    onPair: askToPair,
    onList: () => browserList(),
    onAction: (action, id) => browserAction(action, id),
    onOptions: () => ({ categories: [...Object.keys(CATEGORIES), 'Other', 'Torrents'], accent: accentColor(), downloadDir: manager.settings.downloadDir, version: app.getVersion() }),
    onFormats: (url) => manager.mediaTools.probe(url),
    getToken: () => manager.settings.browserToken,
    requireToken: () => manager.settings.browserRequireToken !== false,
    log
  })
  if (manager.settings.browserIntegration) {
    const ok = await integration.start()
    if (!ok) log('browser integration port is busy')
  }

  rssWatcher.start()
  vpnGuard.start()
  try { lastClipboard = clipboard.readText().trim() } catch {}
  setInterval(pollClipboard, 1200)
  setTimeout(maybeUpdateYtdlp, 90 * 1000)
  setInterval(maybeUpdateYtdlp, 3 * 3600 * 1000)
  // Retry failed downloads right away when the connection comes back.
  let online = net.isOnline()
  setInterval(() => {
    const now = net.isOnline()
    if (now && !online) {
      log('network is back, retrying failed downloads')
      manager.retryFailed(true)
    }
    online = now
  }, 5000)
  const c = getCompanions()
  c.updateJumpList()
  if (manager.settings.miniOpen) c.toggleMini(true)
  c.handleFlags(process.argv)
  handleArgs(process.argv)
  log(`OSDM ${app.getVersion()} started`)
})

app.on('window-all-closed', () => {
  if (!manager.settings.closeToTray) { quitting = true; app.quit() }
})

let shutdownDone = false
app.on('before-quit', async (e) => {
  quitting = true
  if (shutdownDone) return
  e.preventDefault()
  try {
    integration?.stop()
    await manager.saveSettings()
    await manager.shutdown()
    await activity.save().catch(() => {})
  } catch (err) {
    log('shutdown error: ' + err.message)
  }
  shutdownDone = true
  setTrayAnimation(false)
  tray?.destroy()
  app.quit()
})

export { ACTIVE }

// No page in this app needs the camera, location, notifications from the web, and so on, and no page may embed a webview.
app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, cb) => cb(false))
  session.defaultSession.setPermissionCheckHandler(() => false)
})
app.on('web-contents-created', (_e, wc) => {
  wc.on('will-attach-webview', (e) => e.preventDefault())
})
