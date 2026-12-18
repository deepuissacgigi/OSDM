// Generates build/icon.png (512px) and build/icon.ico (16-256px) with no dependencies.
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'build')
fs.mkdirSync(out, { recursive: true })

import { draw } from '../src/main/logo.js'

const CRC = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0 }
  return (buf) => { let c = 0xffffffff; for (const b of buf) c = t[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
})()

function png (size) {
  const rgba = draw(size)
  const raw = Buffer.alloc((size * 4 + 1) * size)
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const crc = Buffer.alloc(4); crc.writeUInt32BE(CRC(td))
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

fs.writeFileSync(path.join(out, 'icon.png'), png(512))

const sizes = [16, 24, 32, 48, 64, 128, 256]
const images = sizes.map(png)
const header = Buffer.alloc(6)
header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(sizes.length, 4)
let offset = 6 + 16 * sizes.length
const dir = Buffer.alloc(16 * sizes.length)
sizes.forEach((sz, n) => {
  const o = n * 16
  dir[o] = sz >= 256 ? 0 : sz; dir[o + 1] = sz >= 256 ? 0 : sz
  dir.writeUInt16LE(1, o + 4); dir.writeUInt16LE(32, o + 6)
  dir.writeUInt32LE(images[n].length, o + 8); dir.writeUInt32LE(offset, o + 12)
  offset += images[n].length
})
fs.writeFileSync(path.join(out, 'icon.ico'), Buffer.concat([header, dir, ...images]))

// Extension icons
const extIcons = path.join(out, '..', 'extension', 'icons')
fs.mkdirSync(extIcons, { recursive: true })
for (const sz of [16, 32, 48, 128]) fs.writeFileSync(path.join(extIcons, `icon${sz}.png`), png(sz))
console.log('icons written to', out)
