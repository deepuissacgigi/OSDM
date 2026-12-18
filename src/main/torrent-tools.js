import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import createTorrent from 'create-torrent'

/** Network adapters that currently have an address (for the VPN picker). */
export function listAdapters () {
  const out = []
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    const real = (addrs || []).filter((a) => !a.internal)
    if (real.length) out.push({ name, address: real[0].address })
  }
  return out
}

export function adapterUp (name) {
  return listAdapters().some((a) => a.name === name)
}

/**
 * Kill switch: while the chosen adapter (the VPN) is gone, every torrent is paused.
 * When it comes back, only the torrents this guard paused are resumed.
 */
export class VpnGuard {
  constructor ({ manager, log, onChange }) {
    this.manager = manager
    this.log = log || (() => {})
    this.onChange = onChange || (() => {})
    this.paused = new Set()
    this.blocked = false
    this.timer = null
  }

  start () { this.stop(); this.timer = setInterval(() => this.check(), 3000) }
  stop () { if (this.timer) clearInterval(this.timer); this.timer = null }

  check () {
    const name = this.manager.settings.torrentVpnAdapter
    if (!name) {
      if (this.blocked) this.release()
      return
    }
    const up = adapterUp(name)
    if (!up && !this.blocked) {
      this.blocked = true
      const ids = this.manager.items.filter((i) => i.type === 'torrent' && ['downloading', 'connecting', 'seeding', 'queued', 'awaiting-selection'].includes(i.status)).map((i) => i.id)
      for (const id of ids) this.paused.add(id)
      if (ids.length) this.manager.pause(ids)
      this.log(`VPN adapter "${name}" is down: paused ${ids.length} torrent(s)`)
      this.onChange(true, ids.length)
    } else if (up && this.blocked) {
      this.release()
    }
  }

  release () {
    this.blocked = false
    const ids = [...this.paused]
    this.paused.clear()
    if (ids.length) this.manager.resume(ids)
    this.log(`VPN adapter is back: resumed ${ids.length} torrent(s)`)
    this.onChange(false, ids.length)
  }
}

/** Build a .torrent file for a file or folder. Resolves with the Buffer. */
export function makeTorrent (source, { trackers = [], isPrivate = false, comment = '', name = '' } = {}) {
  return new Promise((resolve, reject) => {
    const opts = { private: !!isPrivate, comment: comment || undefined, name: name || path.basename(source) }
    if (trackers.length) opts.announceList = trackers.map((t) => [t])
    try { if (!fs.existsSync(source)) return reject(new Error('That file or folder does not exist')) } catch (e) { return reject(e) }
    createTorrent(source, opts, (err, buf) => (err ? reject(err) : resolve(buf)))
  })
}
