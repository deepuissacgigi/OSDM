import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseFeed, matchesFilters } from '../src/main/rss.js'
import { VpnGuard, makeTorrent, listAdapters } from '../src/main/torrent-tools.js'
import { TorrentDownload, customTrackers } from '../src/main/engine/torrent-download.js'

const RSS = `<?xml version="1.0"?><rss><channel>
<item><title>Ubuntu 24.04 desktop amd64</title><guid>a1</guid><link>https://example.com/ubuntu.torrent</link></item>
<item><title><![CDATA[Fedora &amp; friends 41]]></title><guid>b2</guid><description>magnet:?xt=urn:btih:c12fe1c06bba254a9dc9f519b335aa7c1367a88a&amp;dn=fedora</description><link>https://example.com/page</link></item>
<item><title>Podcast 12</title><guid>c3</guid><enclosure url="https://example.com/ep12.mp3" type="audio/mpeg"/></item>
</channel></rss>`

test('RSS parsing finds magnets, enclosures and links', () => {
  const items = parseFeed(RSS)
  assert.equal(items.length, 3)
  assert.equal(items[0].link, 'https://example.com/ubuntu.torrent')
  assert.match(items[1].link, /^magnet:\?xt=urn:btih:c12fe1c0.*&dn=fedora/)
  assert.equal(items[1].title, 'Fedora & friends 41')
  assert.equal(items[2].link, 'https://example.com/ep12.mp3')
})

test('RSS parsing reads Atom entries', () => {
  const items = parseFeed('<feed><entry><title>One</title><id>x</id><link href="https://e.com/1"/></entry></feed>')
  assert.deepEqual(items.map((i) => i.link), ['https://e.com/1'])
})

test('feed filters: words, regex and exclusions', () => {
  assert.equal(matchesFilters('Ubuntu 24.04 amd64', 'ubuntu', ''), true)
  assert.equal(matchesFilters('Ubuntu 24.04 arm64', 'ubuntu', 'arm64'), false)
  assert.equal(matchesFilters('Show S02E05 720p', '/S\\d\\dE\\d\\d/', ''), true)
  assert.equal(matchesFilters('anything', '', ''), true)
  assert.equal(matchesFilters('Fedora', 'ubuntu, debian', ''), false)
})

test('custom tracker list keeps only valid tracker URLs', () => {
  assert.deepEqual(customTrackers('udp://a.example:80/announce\nnot a url, https://b.example/announce'), ['udp://a.example:80/announce', 'https://b.example/announce'])
})

test('seed time limit stops seeding; ratio still wins', () => {
  const item = { id: 't', uploaded: 0, size: 100, seedingSince: Date.now() - 3 * 3600000 }
  const dl = new TorrentDownload(item, { settings: { torrentRatioLimit: 0, torrentSeedHours: 2 } })
  assert.equal(dl.shouldSeed(), false)
  item.seedTimeLimit = 5
  assert.equal(dl.shouldSeed(), true)
  const dl2 = new TorrentDownload({ id: 'u', uploaded: 300, size: 100 }, { settings: { torrentRatioLimit: 2 } })
  assert.equal(dl2.shouldSeed(), false)
})

test('file priority is stored and banned peers are remembered', () => {
  const item = { id: 't', files: [{ index: 0, selected: true }, { index: 1, selected: true }] }
  const dl = new TorrentDownload(item, { settings: {} })
  dl.setFilePriority(1, 'high')
  dl.setFilePriority(0, 'bogus')
  assert.equal(item.files[1].priority, 'high')
  assert.equal(item.files[0].priority, undefined)
  dl.banPeer('203.0.113.9:6881')
  dl.banPeer('[2001:db8::1]:6881')
  assert.deepEqual(item.bannedPeers.sort(), ['2001:db8::1', '203.0.113.9'])
})

test('VPN guard pauses torrents when the adapter is missing and resumes them after', () => {
  const calls = []
  const manager = {
    settings: { torrentVpnAdapter: 'no-such-adapter-xyz' },
    items: [{ id: 'a', type: 'torrent', status: 'downloading' }, { id: 'b', type: 'http', status: 'downloading' }, { id: 'c', type: 'torrent', status: 'completed' }],
    pause: (ids) => calls.push(['pause', ids]),
    resume: (ids) => calls.push(['resume', ids])
  }
  const g = new VpnGuard({ manager })
  g.check()
  assert.deepEqual(calls, [['pause', ['a']]])
  g.check() // still down: nothing more happens
  assert.equal(calls.length, 1)
  const real = listAdapters()[0]
  if (real) {
    manager.settings.torrentVpnAdapter = real.name
    g.check()
    assert.deepEqual(calls[1], ['resume', ['a']])
  }
  manager.settings.torrentVpnAdapter = ''
  g.check()
})

test('makeTorrent builds a valid .torrent for a file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'osdm-mk-'))
  const file = path.join(dir, 'data.bin')
  fs.writeFileSync(file, Buffer.alloc(100000, 7))
  const buf = await makeTorrent(file, { trackers: ['udp://t.example:80/announce'], isPrivate: true })
  const text = Buffer.from(buf).toString('latin1')
  assert.ok(text.startsWith('d'))
  assert.ok(text.includes('data.bin'))
  assert.ok(text.includes('7:privatei1e'))
  await assert.rejects(makeTorrent(path.join(dir, 'missing.bin')))
  fs.rmSync(dir, { recursive: true, force: true })
})

test('sequential download with priorities and limits completes from a local seeder', { timeout: 60000 }, async () => {
  const crypto = await import('node:crypto')
  const { default: WebTorrent } = await import('webtorrent')
  const { TorrentClient } = await import('../src/main/engine/torrent-download.js')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'osdm-seq-'))
  const srcDir = path.join(tmp, 'src', 'pack')
  fs.mkdirSync(srcDir, { recursive: true })
  fs.writeFileSync(path.join(srcDir, 'a.bin'), crypto.randomBytes(400 * 1024))
  fs.writeFileSync(path.join(srcDir, 'b.bin'), crypto.randomBytes(300 * 1024))
  const seeder = new WebTorrent({ dht: false, lsd: false, natUpnp: false, natPmp: false, utp: false, tracker: false })
  const seeded = await new Promise((resolve) => seeder.seed(srcDir, { announce: [], private: true }, resolve))
  await new Promise((resolve) => seeder.listening ? resolve() : seeder.once('listening', resolve))
  const port = seeder.address().port
  const settings = { torrentDht: false, torrentUpnp: false, torrentUtp: false, torrentExtraTrackers: false, torrentAskFiles: false, torrentSeed: false, torrentEncryption: 'off' }
  const tc = new TorrentClient({ settings: () => settings })
  const item = { id: 't2', magnet: seeded.magnetURI, downloaded: 0, sequential: true, uploadLimit: 50000, speedLimit: 50 * 1024 * 1024, autoSelect: true }
  const dl = new TorrentDownload(item, { settings, torrentClient: tc, torrentDataDir: path.join(tmp, 'meta'), resolveDir: () => path.join(tmp, 'out'), log: () => {} })
  const result = new Promise((resolve) => { dl.once('done', () => resolve('done')); dl.once('failed', (e) => resolve('failed:' + e.message)) })
  let sawPieces = false
  dl.on('meta', () => { dl.setFilePriority(1, 'high'); if (dl.pieceMap().length) sawPieces = true })
  await dl.start()
  const addPeer = () => { try { dl.torrent.addPeer('127.0.0.1:' + port) } catch { setTimeout(addPeer, 100) } }
  addPeer()
  const timer = setInterval(() => dl.tick(), 200)
  let guard
  const outcome = await Promise.race([result, new Promise((r) => { guard = setTimeout(() => r('timeout'), 30000) })])
  clearTimeout(guard)
  clearInterval(timer)
  if (outcome !== 'done') { await tc.destroy(); await new Promise((r) => seeder.destroy(r)) }
  assert.equal(outcome, 'done')
  assert.ok(sawPieces)
  assert.equal(item.files[1].priority, 'high')
  assert.equal(fs.statSync(path.join(tmp, 'out', 'pack', 'a.bin')).size, 400 * 1024)
  await tc.destroy()
  await new Promise((r) => seeder.destroy(r))
  fs.rmSync(tmp, { recursive: true, force: true })
})
