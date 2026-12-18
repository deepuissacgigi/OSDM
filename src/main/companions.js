import { app, BrowserWindow, nativeImage, screen, shell } from 'electron'
import path from 'node:path'
import fs from 'node:fs'

const ACTIVE = new Set(['connecting', 'downloading', 'verifying', 'processing', 'awaiting-selection'])

/** 16x16 white glyphs for the taskbar thumbnail buttons, drawn in code. */
function glyph (kind) {
  const size = 16
  const buf = Buffer.alloc(size * size * 4)
  const put = (x, y) => { const o = (y * size + x) * 4; buf[o] = buf[o + 1] = buf[o + 2] = buf[o + 3] = 255 }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (kind === 'pause' && y >= 3 && y <= 12 && ((x >= 4 && x <= 6) || (x >= 9 && x <= 11))) put(x, y)
      // Right-pointing triangle.
      if (kind === 'play' && y >= 3 && y <= 12 && x >= 5 && x - 5 <= (y <= 7.5 ? (y - 3) * 1.4 : (12 - y) * 1.4)) put(x, y)
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size })
}

/**
 * The small windows around the main one: an always-on-top mini window, the
 * tray pop-up, taskbar thumbnail buttons and the jump list.
 */
export class Companions {
  constructor ({ manager, root, icon, showWindow, promptAdd, colors, log, t = (s) => s }) {
    this.t = t
    this.manager = manager
    this.root = root
    this.icon = icon
    this.showWindow = showWindow
    this.promptAdd = promptAdd
    this.colors = colors
    this.log = log
    this.mini = null
    this.popup = null
    this.last = null
    this.timer = null
    this.jumpTimer = null
    this.popupHiddenAt = 0
  }

  // ---------- shared page ----------

  makeWindow (opts, mode) {
    const c = this.colors()
    const w = new BrowserWindow({
      frame: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      show: false,
      icon: this.icon,
      backgroundColor: c.solid,
      webPreferences: {
        preload: path.join(this.root, 'src', 'preload', 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false
      },
      ...opts
    })
    w.loadFile(path.join(this.root, 'src', 'renderer', 'mini.html'), { hash: mode })
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    w.webContents.on('will-navigate', (e) => e.preventDefault())
    w.webContents.on('did-finish-load', () => this.push(true))
    return w
  }

  /** What the mini window and pop-up show. */
  summary () {
    const items = this.manager.snapshot()
    const pct = (i) => (i.status === 'completed' || i.status === 'seeding' ? 1 : i.size > 0 ? i.downloaded / i.size : -1)
    const pick = (i) => ({ id: i.id, filename: i.filename, status: i.status, speed: i.speed, eta: i.eta, progress: pct(i), category: i.category, size: i.size })
    const running = items.filter((i) => ACTIVE.has(i.status)).sort((a, b) => (b.speed || 0) - (a.speed || 0))
    const waiting = items.filter((i) => ['queued', 'paused', 'error', 'scheduled'].includes(i.status)).sort((a, b) => (a.order || 0) - (b.order || 0))
    const done = items.filter((i) => i.status === 'completed' || i.status === 'seeding').sort((a, b) => (b.completedAt || 0) - (a.completedAt || 0))
    const c = this.colors()
    return {
      totals: this.manager.totals(),
      running: running.slice(0, 6).map(pick),
      waiting: waiting.slice(0, 6).map(pick),
      waitingCount: waiting.length,
      done: done.slice(0, 3).map(pick),
      altSpeedActive: !!this.manager.settings.altSpeedActive,
      dark: c.dark,
      accent: c.accent
    }
  }

  /** Called on every state change; sends at most twice a second. */
  update () {
    if (this.timer) return
    this.timer = setTimeout(() => { this.timer = null; this.push() }, 500)
  }

  push () {
    const visible = (w) => w && !w.isDestroyed() && w.isVisible()
    if (!visible(this.mini) && !visible(this.popup)) return
    const s = this.summary()
    for (const w of [this.mini, this.popup]) if (visible(w)) w.webContents.send('mini-state', s)
  }

  // ---------- mini window ----------

  toggleMini (open = !(this.mini && !this.mini.isDestroyed() && this.mini.isVisible())) {
    if (!open) {
      if (this.mini && !this.mini.isDestroyed()) this.mini.close()
      this.manager.updateSettings({ miniOpen: false })
      return false
    }
    if (!this.mini || this.mini.isDestroyed()) {
      const b = this.manager.settings.miniBounds || {}
      const area = screen.getPrimaryDisplay().workArea
      const width = 330
      const height = 128
      const onScreen = Number.isFinite(b.x) && screen.getAllDisplays().some((d) => b.x >= d.workArea.x - 20 && b.x < d.workArea.x + d.workArea.width - 40 && b.y >= d.workArea.y - 20 && b.y < d.workArea.y + d.workArea.height - 40)
      this.mini = this.makeWindow({
        width,
        height,
        x: onScreen ? b.x : area.x + area.width - width - 24,
        y: onScreen ? b.y : area.y + area.height - height - 24,
        alwaysOnTop: true,
        title: 'Open Source Download Manager — mini window'
      }, 'mini')
      this.mini.setAlwaysOnTop(true, 'floating')
      this.mini.once('ready-to-show', () => this.mini?.showInactive())
      this.mini.on('moved', () => {
        const { x, y } = this.mini.getBounds()
        this.manager.updateSettings({ miniBounds: { x, y } })
      })
      this.mini.on('closed', () => { this.mini = null })
    } else this.mini.showInactive()
    this.manager.updateSettings({ miniOpen: true })
    return true
  }

  // ---------- tray pop-up ----------

  togglePopup (tray) {
    if (this.popup && !this.popup.isDestroyed() && this.popup.isVisible()) { this.popup.hide(); return }
    // A click on the tray icon blurs (and hides) the pop-up just before this runs.
    if (Date.now() - this.popupHiddenAt < 250) return
    if (!this.popup || this.popup.isDestroyed()) {
      this.popup = this.makeWindow({ width: 360, height: 420, alwaysOnTop: true, title: 'Open Source Download Manager' }, 'tray')
      this.popup.on('blur', () => { if (!this.popup.webContents.isDevToolsOpened()) { this.popup.hide(); this.popupHiddenAt = Date.now() } })
      this.popup.on('closed', () => { this.popup = null })
      this.popup.once('ready-to-show', () => this.placePopup(tray, true))
      return
    }
    this.placePopup(tray, true)
  }

  placePopup (tray, show) {
    const p = this.popup
    if (!p || p.isDestroyed()) return
    const tb = tray.getBounds()
    const d = screen.getDisplayNearestPoint({ x: tb.x || 0, y: tb.y || 0 })
    const wa = d.workArea
    const [w, h] = p.getSize()
    let x = Math.round(tb.x + tb.width / 2 - w / 2)
    let y = Math.round(tb.y - h - 8)
    if (!tb.width) { x = wa.x + wa.width - w - 12; y = wa.y + wa.height - h - 12 }
    if (wa.y > d.bounds.y) y = wa.y + 8 // taskbar at the top
    if (wa.x > d.bounds.x) x = wa.x + 8 // taskbar on the left
    x = Math.max(wa.x + 8, Math.min(x, wa.x + wa.width - w - 8))
    y = Math.max(wa.y + 8, Math.min(y, wa.y + wa.height - h - 8))
    p.setPosition(x, y)
    if (show) { p.show(); p.focus(); this.push() }
  }

  /** Pop-up asks for a height that fits its content. */
  fitPopup (height) {
    const p = this.popup
    if (!p || p.isDestroyed()) return
    const h = Math.max(160, Math.min(560, Math.round(height)))
    const [w, cur] = p.getSize()
    if (Math.abs(cur - h) < 2) return
    const [x, y] = p.getPosition()
    p.setBounds({ x, y: y + cur - h, width: w, height: h })
  }

  hidePopup () { if (this.popup && !this.popup.isDestroyed()) this.popup.hide() }

  // ---------- taskbar ----------

  thumbar (win) {
    if (process.platform !== 'win32' || !win || win.isDestroyed()) return
    try {
      win.setThumbarButtons([
        { tooltip: this.t('Resume all'), icon: glyph('play'), click: () => this.manager.resumeAll() },
        { tooltip: this.t('Pause all'), icon: glyph('pause'), click: () => this.manager.pauseAll() }
      ])
    } catch (err) { this.log(`thumbar: ${err.message}`) }
  }

  /** Command line that starts this app with extra arguments (dev runs need the app folder). */
  launchArgs (...args) {
    const quote = (a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '')}"` : a)
    const pre = app.isPackaged ? [] : [app.getAppPath()]
    return [...pre, ...args].map(quote).join(' ')
  }

  updateJumpList () {
    if (process.platform !== 'win32') return
    clearTimeout(this.jumpTimer)
    this.jumpTimer = setTimeout(() => {
      const exe = process.execPath
      const t = this.t
      const task = (title, description, ...args) => ({ type: 'task', title: t(title), description: t(description), program: exe, args: this.launchArgs(...args), iconPath: exe, iconIndex: 0 })
      const recent = this.manager.items
        .filter((i) => i.status === 'completed' && i.path && fs.existsSync(i.path))
        .sort((a, b) => (b.completedAt || 0) - (a.completedAt || 0))
        .slice(0, 6)
        .map((i) => ({ ...task('', '', '--reveal', i.path), title: i.filename.length > 60 ? i.filename.slice(0, 57) + '…' : i.filename, description: i.path }))
      const list = [
        {
          type: 'tasks',
          items: [
            task('Add download…', 'Add a link or magnet', '--add'),
            task('Mini window', 'Small always-on-top window', '--mini'),
            task('Resume all', 'Resume all downloads', '--resume-all'),
            task('Pause all', 'Pause all downloads', '--pause-all')
          ]
        }
      ]
      if (recent.length) list.unshift({ type: 'custom', name: t('Recent downloads'), items: recent })
      try {
        const r = app.setJumpList(list)
        if (r && r !== 'ok') this.log(`jump list: ${r}`)
      } catch (err) { this.log(`jump list: ${err.message}`) }
    }, 1500)
  }

  /** Command-line flags from the taskbar jump list. Returns true when one was handled. */
  handleFlags (argv) {
    let handled = false
    const n = argv.indexOf('--reveal')
    if (n >= 0 && argv[n + 1]) {
      const p = argv[n + 1]
      if (fs.existsSync(p)) shell.showItemInFolder(p)
      handled = true
    }
    if (argv.includes('--mini')) { this.toggleMini(true); handled = true }
    if (argv.includes('--pause-all')) { this.manager.pauseAll(); handled = true }
    if (argv.includes('--resume-all')) { this.manager.resumeAll(); handled = true }
    if (argv.includes('--add')) { this.showWindow(); this.promptAdd({}); handled = true }
    return handled
  }

  /** Mini window and pop-up buttons. */
  action (a) {
    const m = this.manager
    switch (a?.act) {
      case 'show': this.hidePopup(); this.showWindow(); break
      case 'pause-all': m.pauseAll(); break
      case 'resume-all': m.resumeAll(); break
      case 'add': this.hidePopup(); this.showWindow(); this.promptAdd({}); break
      case 'mini': this.hidePopup(); this.toggleMini(); break
      case 'close-mini': this.toggleMini(false); break
      case 'alt-speed': m.updateSettings({ altSpeedActive: !m.settings.altSpeedActive }); break
      case 'toggle': {
        const i = m.get(a.id)
        if (!i) break
        if (ACTIVE.has(i.status) || i.status === 'queued' || i.status === 'seeding') m.pause([i.id])
        else m.resume([i.id])
        break
      }
      case 'reveal': {
        const i = m.get(a.id)
        if (i?.path && fs.existsSync(i.path)) shell.showItemInFolder(i.path)
        this.hidePopup()
        break
      }
      case 'fit': this.fitPopup(a.height); break
    }
    this.update()
  }
}
