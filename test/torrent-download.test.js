import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import WebTorrent from 'webtorrent'
import { TorrentClient, TorrentDownload, magnetInfoHash } from '../src/main/engine/torrent-download.js'

// WebTorrent can log after its client is destroyed; ignore that teardown noise.
process.on('uncaughtException', (e) => { if (!/_debugId/.test(e.message)) throw e })

test('magnet info hash parsing', () => {
  assert.equal(magnetInfoHash('magnet:?xt=urn:btih:C12FE1C06BBA254A9DC9F519B335AA7C1367A88A&dn=x'), 'c12fe1c06bba254a9dc9f519b335aa7c1367a88a')
  assert.equal(magnetInfoHash('magnet:?xt=urn:btih:YEX6BQDLXISUVHOJ6UM3GNNKPQJWPKEK').length, 40)
  assert.equal(magnetInfoHash('https://example.com'), null)
})

test('downloads a selected file from a local seeder', { timeout: 60000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'osdm-tor-'))
  const srcDir = path.join(tmp, 'src', 'pack')
  fs.mkdirSync(srcDir, { recursive: true })
  const a = crypto.randomBytes(300 * 1024)
  const b = crypto.randomBytes(200 * 1024)
  fs.writeFileSync(path.join(srcDir, 'a.bin'), a)
  fs.writeFileSync(path.join(srcDir, 'b.bin'), b)

  const seeder = new WebTorrent({ dht: false, lsd: false, natUpnp: false, natPmp: false, utp: false, tracker: false })
  const seeded = await new Promise((resolve) => seeder.seed(srcDir, { announce: [], private: true }, resolve))
  await new Promise((resolve) => seeder.listening ? resolve() : seeder.once('listening', resolve))
  const port = seeder.address().port

  const settings = { torrentDht: false, torrentUpnp: false, torrentUtp: false, torrentExtraTrackers: false, torrentAskFiles: true, torrentSeed: false }
  const tc = new TorrentClient({ settings: () => settings })
  const item = { id: 't1', magnet: seeded.magnetURI, downloaded: 0 }
  const dl = new TorrentDownload(item, {
    settings,
    torrentClient: tc,
    torrentDataDir: path.join(tmp, 'meta'),
    resolveDir: () => path.join(tmp, 'out'),
    log: () => {}
  })

  const result = new Promise((resolve) => {
    dl.on('select-files', () => {
      const idx = item.files.find((f) => f.path.endsWith('b.bin')).index
      dl.setSelection([idx])
    })
    dl.once('done', () => resolve('done'))
    dl.once('failed', (e) => resolve('failed:' + e.message))
  })
  await dl.start()
  dl.torrent.once('infoHash', () => {})
  const addPeer = () => { try { dl.torrent.addPeer('127.0.0.1:' + port) } catch { setTimeout(addPeer, 100) } }
  addPeer()
  const timer = setInterval(() => dl.tick(), 200)

  assert.equal(await result, 'done')
  clearInterval(timer)
  assert.equal(item.status, 'completed')
  assert.equal(item.size, b.length)
  const out = path.join(tmp, 'out', 'pack', 'b.bin')
  assert.ok(fs.readFileSync(out).equals(b))
  assert.ok(fs.existsSync(item.torrentFile), 'metadata saved for resume')

  await tc.destroy()
  await new Promise((resolve) => seeder.destroy(resolve))
  fs.rmSync(tmp, { recursive: true, force: true })
})
