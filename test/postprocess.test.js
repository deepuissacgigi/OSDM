import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isArchive, extractArchive, systemTar } from '../src/main/postprocess.js'
import { makeZip } from '../scripts/build-extension.js'

test('recognises archives and skips later parts of split RARs', () => {
  for (const f of ['a.zip', 'b.7z', 'c.rar', 'd.part1.rar', 'e.tar.gz', 'f.tgz', 'g.tar.xz']) assert.ok(isArchive(f), f)
  for (const f of ['a.part2.rar', 'b.part10.rar', 'c.exe', 'd.gz', 'e.iso', 'f.zipx']) assert.ok(!isArchive(f), f)
})

test('extracts a zip into a folder beside it, flattening a single top folder', { skip: !systemTar() }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'osdm-extract-'))
  try {
    const flat = path.join(dir, 'photos.zip')
    fs.writeFileSync(flat, makeZip([{ name: 'a.txt', data: Buffer.from('A') }, { name: 'sub/b.txt', data: Buffer.from('B') }]))
    const r1 = await extractArchive(flat)
    assert.equal(r1.dir, path.join(dir, 'photos'))
    assert.equal(fs.readFileSync(path.join(r1.dir, 'sub', 'b.txt'), 'utf8'), 'B')

    const nested = path.join(dir, 'tool-1.0.zip')
    fs.writeFileSync(nested, makeZip([{ name: 'tool/readme.txt', data: Buffer.from('R') }]))
    const r2 = await extractArchive(nested, { deleteArchive: true })
    assert.equal(r2.dir, path.join(dir, 'tool'))
    assert.ok(fs.existsSync(path.join(dir, 'tool', 'readme.txt')))
    assert.ok(!fs.existsSync(nested), 'archive deleted')

    const bad = path.join(dir, 'broken.zip')
    fs.writeFileSync(bad, 'not a zip at all')
    await assert.rejects(extractArchive(bad))
    assert.ok(!fs.existsSync(path.join(dir, 'broken')), 'no empty folder left behind')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('refuses an archive that unpacks to more than the limit', { skip: !systemTar() }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'osdm-bomb-'))
  try {
    const file = path.join(dir, 'bomb.zip')
    fs.writeFileSync(file, makeZip([{ name: 'zeros.bin', data: Buffer.alloc(3 * 1024 * 1024) }]))
    await assert.rejects(extractArchive(file, { limits: { maxBytes: 1024 * 1024, maxFiles: 10 } }), /zip bomb/)
    assert.ok(!fs.existsSync(path.join(dir, 'bomb')), 'nothing left behind')
    assert.ok(fs.existsSync(file), 'archive kept')
    const ok = await extractArchive(file)
    assert.ok(fs.existsSync(path.join(ok.dir, 'zeros.bin')))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
