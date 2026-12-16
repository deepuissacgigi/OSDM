import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Stats, dayKey } from '../src/main/stats.js'

test('counts bytes per day, files per site and type, and survives a reload', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'osdm-stats-')), 'stats.json')
  const s = new Stats(file)
  const now = new Date(2026, 11, 16, 12).getTime()
  s.addBytes(1000, now)
  s.addBytes(500, now - 86400000)
  s.addBytes(-5, now)
  s.fileDone({ url: 'https://www.example.com/a.zip', size: 1000, category: 'Compressed' }, now)
  s.fileDone({ url: 'https://cdn.example.com/b.mp4', size: 300, category: 'Video' }, now)
  s.fileDone({ type: 'torrent', size: 50, category: 'Torrents' }, now)
  s.sample(2000, 0.5)
  s.sample(0, 0.5)
  await s.save()

  const r = new Stats(file)
  r.load()
  const sum = r.summary(now)
  assert.equal(sum.totalBytes, 1500)
  assert.equal(sum.todayBytes, 1000)
  assert.equal(sum.weekBytes, 1500)
  assert.equal(sum.totalFiles, 3)
  assert.equal(sum.days.length, 30)
  assert.equal(sum.days.at(-1).date, dayKey(now))
  assert.equal(sum.days.at(-1).files, 3)
  assert.deepEqual(sum.hosts.map((h) => h.name), ['example.com', 'cdn.example.com', 'BitTorrent'])
  assert.equal(sum.types[0].name, 'Compressed')
  assert.equal(sum.peakSpeed, 2000)
  assert.equal(sum.avgSpeed, 3000) // 1500 bytes over 0.5 s of activity
})
