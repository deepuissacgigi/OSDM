import { app } from 'electron'
import updaterPkg from 'electron-updater'
import { httpRequest } from './engine/http-client.js'

const { autoUpdater } = updaterPkg
const REPO = { owner: 'deepuissacgigi', repo: 'OSDM' }
const CHECK_EVERY = 6 * 60 * 60 * 1000

function newer (a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0)
  const pb = String(b).replace(/^v/, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0)
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0)
  }
  return false
}

/**
 * Installed builds update themselves from GitHub Releases (electron-updater).
 * The portable build cannot replace itself, so it only tells the user that a
 * new version exists and links to the release page.
 */
export class Updater {
  constructor ({ settings, send, log, notify }) {
    this.getSettings = settings
    this.send = send
    this.log = log
    this.notify = notify
    this.status = { state: 'idle', current: app.getVersion() }
    this.portable = !!process.env.PORTABLE_EXECUTABLE_DIR
    this.enabled = app.isPackaged
    this.timer = null
    if (this.enabled && !this.portable) this.wire()
  }

  get supportsAutoInstall () { return this.enabled && !this.portable }

  set (patch) {
    this.status = { ...this.status, ...patch, current: app.getVersion(), portable: this.portable, supported: this.enabled }
    this.send('update-status', this.status)
  }

  wire () {
    autoUpdater.logger = { info: (m) => this.log('[update] ' + m), warn: (m) => this.log('[update] ' + m), error: (m) => this.log('[update] ' + m), debug: () => {} }
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.on('checking-for-update', () => this.set({ state: 'checking' }))
    autoUpdater.on('update-available', (info) => {
      this.set({ state: 'available', version: info.version, notes: typeof info.releaseNotes === 'string' ? info.releaseNotes : '' })
      if (!autoUpdater.autoDownload) this.notify?.('Update available', `Version ${info.version} is available. Open Settings > About to install it.`)
    })
    autoUpdater.on('update-not-available', () => this.set({ state: 'none' }))
    autoUpdater.on('download-progress', (p) => this.set({ state: 'downloading', percent: Math.round(p.percent) }))
    autoUpdater.on('update-downloaded', (info) => {
      this.set({ state: 'downloaded', version: info.version })
      this.notify?.('Update ready', `Version ${info.version} will be installed when you restart the app.`)
    })
    autoUpdater.on('error', (err) => this.set({ state: 'error', error: err?.message || String(err) }))
  }

  start () {
    if (!this.enabled) { this.set({ state: 'dev' }); return }
    const s = this.getSettings()
    if (s.autoCheckUpdates === false) return
    setTimeout(() => this.check(false), 15000)
    this.timer = setInterval(() => this.check(false), CHECK_EVERY)
  }

  async check (manual = true) {
    if (!this.enabled) {
      this.set({ state: 'dev' })
      return this.status
    }
    if (this.portable) return this.checkPortable(manual)
    autoUpdater.autoDownload = this.getSettings().autoDownloadUpdates !== false
    try {
      await autoUpdater.checkForUpdates()
    } catch (err) {
      this.set({ state: 'error', error: err.message })
    }
    return this.status
  }

  async download () {
    if (!this.supportsAutoInstall) return
    try { await autoUpdater.downloadUpdate() } catch (err) { this.set({ state: 'error', error: err.message }) }
  }

  install () {
    if (this.status.state === 'downloaded') autoUpdater.quitAndInstall(false, true)
  }

  async checkPortable (manual) {
    this.set({ state: 'checking' })
    try {
      const { res } = await httpRequest(`https://api.github.com/repos/${REPO.owner}/${REPO.repo}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'OSDM-updater' },
        timeout: 15000
      })
      let body = ''
      for await (const c of res) body += c
      if (res.statusCode !== 200) throw new Error(`GitHub responded ${res.statusCode}`)
      const rel = JSON.parse(body)
      if (newer(rel.tag_name, app.getVersion())) {
        this.set({ state: 'available', version: rel.tag_name.replace(/^v/, ''), url: rel.html_url })
        if (!manual) this.notify?.('Update available', `Version ${rel.tag_name.replace(/^v/, '')} is available. Download it from the releases page.`)
      } else this.set({ state: 'none' })
    } catch (err) {
      this.set({ state: 'error', error: err.message })
    }
    return this.status
  }

  get releasesUrl () { return `https://github.com/${REPO.owner}/${REPO.repo}/releases/latest` }
}

export { newer }
