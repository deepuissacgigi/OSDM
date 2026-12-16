import {
  app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, Notification, clipboard,
  nativeImage, nativeTheme, powerSaveBlocker, net
} from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { DownloadManager, ACTIVE } from './engine/manager.js'
import { IntegrationServer } from './integration.js'
import { Updater } from './updater.js'
import { StateDiffer } from './state-diff.js'
import { scanWithDefender, isArchive, extractArchive, systemTar } from './postprocess.js'
import { classifyLinks, fetchPageLinks, cookieHeaderFor } from './grabber.js'
import { httpRequest } from './engine/http-client.js'
import { filenameFromDisposition, filenameFromUrl, isMagnet, isHttpUrl, CATEGORIES, freeSpace } from './engine/util.js'
import { isFtpUrl } from './engine/ftp-download.js'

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
  return dark ? { color: '#14161b', symbolColor: '#e6e8ee', bg: '#14161b' } : { color: '#f4f5f8', symbolColor: '#1d2129', bg: '#f4f5f8' }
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

// ---------------- tray ----------------

function createTray () {
  const img = nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 })
  tray = new Tray(img)
  tray.setToolTip('Open Source Download Manager')
  tray.on('click', showWindow)
  updateTrayMenu()
}

function updateTrayMenu () {
  if (!tray) return
  const s = manager.settings
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Open Source Download Manager', click: showWindow },
    { label: 'Add URL…', click: () => { showWindow(); send('prompt-add', {}) } },
    { type: 'separator' },
    { label: 'Resume all', click: () => manager.resumeAll() },
    { label: 'Pause all', click: () => manager.pauseAll() },
    { label: 'Alternative speed limit', type: 'checkbox', checked: !!s.altSpeedActive, click: (mi) => manager.updateSettings({ altSpeedActive: mi.checked }).then(updateTrayMenu) },
    { label: 'Watch clipboard', type: 'checkbox', checked: !!s.clipboardMonitor, click: (mi) => manager.updateSettings({ clipboardMonitor: mi.checked }) },
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; app.quit() } }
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

manager.on('item-done', async (item) => {
  if (item._notifiedDone) return
  item._notifiedDone = true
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
    if (r.result === 'threat') {
      notify('Threat found in download', `${item.filename}\n${r.detail}. Microsoft Defender has handled it.`, showWindow)
      return
    }
  }
  let opened = target
  if (target && manager.settings.autoExtract && isArchive(target)) {
    const dir = await runExtract(item, manager.settings.extractDeleteArchive)
    if (dir) opened = dir
  }
  notify('Download complete', item.filename || item.url, () => {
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
    return dir
  } catch (err) {
    item.extract = 'failed'
    item.extractDetail = err.message
    log(`extract ${item.filename} failed: ${err.message}`)
    notify('Could not extract', `${item.filename}\n${err.message}`, showWindow)
    return null
  } finally {
    manager.markDirty()
    manager.emitState(true)
  }
}

manager.on('item-failed', (item) => {
  notify('Download failed', `${item.filename || item.url}\n${item.error || ''}`, showWindow)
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
  if (tray) tray.setToolTip(active ? `Open Source Download Manager — ${active} active\n↓ ${fmtSpeed(down)}  ↑ ${fmtSpeed(up)}` : 'Open Source Download Manager')
  const busy = active > 0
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
  const showDialog = req.source === 'browser' ? s.browserShowDialog : true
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

function promptAdd (data) {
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
  const items = argv.slice(1).filter((a) => !a.startsWith('--') && a !== '.')
  for (const a of items) {
    if (isMagnet(a)) promptAdd({ urls: [a], source: 'shell' })
    else if (/^osdm:/i.test(a)) {
      const target = decodeURIComponent(a.replace(/^osdm:(\/\/)?/i, '').replace(/^add\/?\?url=/i, ''))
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

// ---------------- IPC ----------------

function registerIpc () {
  const h = (channel, fn) => ipcMain.handle(channel, (_e, ...args) => fn(...args))

  h('init', () => ({
    items: manager.snapshot(),
    totals: manager.totals(),
    settings: manager.settings,
    version: app.getVersion(),
    dark: nativeTheme.shouldUseDarkColors,
    dataDir,
    extensionDir: app.isPackaged ? path.join(process.resourcesPath, 'extension') : path.join(ROOT, 'extension'),
    integrationOk: !!integration?.server?.listening,
    speedHistory
  }))
  h('add', (opts) => manager.add(opts))
  h('grab-page', (url) => fetchPageLinks(url, {
    proxy: manager.settings.proxyEnabled ? manager.settings.proxy : null,
    userAgent: manager.settings.userAgent || null
  }))
  h('grab-add', (opts) => addPicked(opts))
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
  h('move', (ids, dir) => manager.move(ids, dir))
  h('schedule', (ids, on) => manager.setScheduled(ids, on))
  h('clear-completed', () => manager.clearCompleted())
  h('settings', async (patch) => {
    const before = manager.settings
    const s = await manager.updateSettings(patch)
    if ('startWithWindows' in patch) applyLoginItem()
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
  h('open-path', (p) => shell.openPath(p))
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
  showWindow()
  handleArgs(argv)
})

app.on('open-url', (e, url) => { e.preventDefault(); handleArgs(['', url]) })

app.whenReady().then(async () => {
  if (app.isPackaged) {
    app.setAsDefaultProtocolClient('magnet')
    app.setAsDefaultProtocolClient('osdm')
  }
  Menu.setApplicationMenu(null)
  registerIpc()
  const hidden = process.argv.includes('--hidden') || manager.settings.startMinimized
  createWindow(!hidden)
  createTray()
  manager.startLoops()
  updater = new Updater({ settings: () => manager.settings, send, log, notify })
  updater.start()

  integration = new IntegrationServer({
    port: manager.settings.browserPort || 17788,
    version: app.getVersion(),
    onAdd: externalAdd,
    log
  })
  if (manager.settings.browserIntegration) {
    const ok = await integration.start()
    if (!ok) log('browser integration port is busy')
  }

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
  } catch (err) {
    log('shutdown error: ' + err.message)
  }
  shutdownDone = true
  tray?.destroy()
  app.quit()
})

export { ACTIVE }
