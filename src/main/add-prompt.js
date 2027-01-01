// The download prompt: a small card that slides in at the bottom-left of the screen, above every other window.
import { BrowserWindow, screen, dialog } from 'electron'
import path from 'node:path'
import { describePrompt, addOptions } from './add-prompt-model.js'

const WIDTH = 420
const HEIGHT = 250
const LEAVE_MS = 260 // matches the slide-out in prompt.css

export class AddPrompt {
  constructor ({ root, icon, colors, manager, probe, openFull, log }) {
    Object.assign(this, { root, icon, colors, manager, probe, openFull, log })
    this.win = null
    this.queue = [] // requests waiting for an answer; the first one is on screen
    this.view = null
    this.leaving = null
  }

  show (data) {
    this.queue.push(data)
    if (this.queue.length === 1) this.present()
    else this.send()
  }

  create () {
    this.win = new BrowserWindow({
      width: WIDTH,
      height: HEIGHT,
      frame: false,
      transparent: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      hasShadow: false,
      icon: this.icon,
      title: 'Open Source Download Manager — new download',
      webPreferences: {
        preload: path.join(this.root, 'src', 'preload', 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false
      }
    })
    // The highest level Windows offers, so it is not hidden behind other topmost or full-screen windows.
    this.win.setAlwaysOnTop(true, 'screen-saver')
    this.win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    this.win.webContents.on('will-navigate', (e) => e.preventDefault())
    this.win.on('closed', () => { this.win = null; this.queue = [] })
    this.ready = this.win.loadFile(path.join(this.root, 'src', 'renderer', 'prompt.html'))
  }

  async present () {
    const data = this.queue[0]
    if (!data) return
    clearTimeout(this.leaving)
    const d = describePrompt(data)
    const c = this.colors()
    this.view = { ...d, dir: data.dir || '', folder: this.manager.settings.downloadDir, duplicate: false, dark: c.dark, accent: c.accent }
    try {
      if (!this.win) this.create()
      await this.ready
    } catch (err) {
      this.log('download prompt failed: ' + err.message)
      this.queue = []
      this.openFull(data)
      return
    }
    if (!this.win || this.queue[0] !== data) return
    this.place()
    this.win.showInactive()
    this.win.moveTop()
    this.send(true)
    if (d.kind === 'file' && !d.size) this.fillSize(data)
  }

  /** Bottom-left of the screen the mouse is on. */
  place () {
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
    this.win.setBounds({ x: area.x, y: area.y + area.height - HEIGHT, width: WIDTH, height: HEIGHT })
  }

  send (enter = false) {
    if (!this.win || !this.view) return
    this.win.webContents.send('prompt-state', { ...this.view, more: this.queue.length - 1, enter })
  }

  async fillSize (data) {
    const r = await this.probe(data.urls[0]).catch(() => null)
    if (!r || r.error || this.queue[0] !== data) return
    if (r.size > 0) this.view.size = r.size
    if (!data.filename && r.filename) this.view.name = r.filename
    this.send()
  }

  async action (name) {
    const data = this.queue[0]
    if (!data) return null
    if (name === 'browse') {
      const r = await dialog.showOpenDialog(this.win, { properties: ['openDirectory', 'createDirectory'], defaultPath: this.view.dir || this.view.folder })
      if (!r.canceled && this.queue[0] === data) { this.view.dir = r.filePaths[0]; this.send() }
      return null
    }
    if (name === 'start' || name === 'later') {
      const r = this.manager.add(addOptions(data, { start: name === 'start' ? 'now' : 'paused', dir: this.view.dir, allowDuplicate: this.view.duplicate }, this.manager.settings))
      if (!r.added.length && r.duplicates.length) { this.view.duplicate = true; this.send(); return null }
    } else if (name === 'more') this.openFull({ ...data, dir: this.view.dir || data.dir })
    else if (name !== 'dismiss') return null
    this.next(data)
    return null
  }

  /** Slide out, then show the next waiting request, if any. */
  next (answered) {
    if (this.queue[0] !== answered) return
    this.win?.webContents.send('prompt-state', { leave: true })
    this.leaving = setTimeout(() => {
      this.queue.shift()
      if (this.queue.length) this.present()
      else this.destroy() // gone when not needed: no memory held and it cannot keep the app open
    }, LEAVE_MS)
  }

  destroy () {
    clearTimeout(this.leaving)
    if (this.win && !this.win.isDestroyed()) this.win.destroy()
  }
}
