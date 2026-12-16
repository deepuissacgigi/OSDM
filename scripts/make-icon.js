// Generates build/icon.png (512px) and build/icon.ico (16-256px) with no dependencies.
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'build')
fs.mkdirSync(out, { recursive: true })

const clamp = (v) => Math.max(0, Math.min(1, v))
function sdRoundRect (x, y, cx, cy, hw, hh, r) {
  const qx = Math.abs(x - cx) - hw + r
  const qy = Math.abs(y - cy) - hh + r
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r
}
function sdSegment (x, y, ax, ay, bx, by) {
  const pax = x - ax; const pay = y - ay; const bax = bx - ax; const bay = by - ay
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay))
  return Math.hypot(pax - bax * h, pay - bay * h)
}

function draw (size) {
  const px = Buffer.alloc(size * size * 4)
  const s = size / 24
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      // 3x3 supersampling
      let a = 0; let wr = 0; let wg = 0; let wb = 0
      for (let sy = 0; sy < 3; sy++) {
        for (let sx = 0; sx < 3; sx++) {
          const x = (i + (sx + 0.5) / 3) / s
          const y = (j + (sy + 0.5) / 3) / s
          const box = sdRoundRect(x, y, 12, 12, 11, 11, 6.2)
          if (box > 0) continue
          // background gradient
          const t = (x + y) / 48
          let r = 0x2f + (0x6d - 0x2f) * (1 - t)
          let g = 0x6b + (0x98 - 0x6b) * (1 - t)
          let b = 0xff
          r = 0x1f + (r - 0x1f) * 1; g = g * 1; b = b * 1
          const stroke = 1.15
          const arrow = Math.min(
            sdSegment(x, y, 12, 5.2, 12, 13.8),
            sdSegment(x, y, 12, 14, 8, 10),
            sdSegment(x, y, 12, 14, 16, 10),
            sdSegment(x, y, 7, 18.3, 17, 18.3)
          )
          if (arrow < stroke) { r = 255; g = 255; b = 255 }
          a++; wr += r; wg += g; wb += b
        }
      }
      const o = (j * size + i) * 4
      if (a) {
        px[o] = Math.round(wr / a); px[o + 1] = Math.round(wg / a); px[o + 2] = Math.round(wb / a)
        px[o + 3] = Math.round((a / 9) * 255)
      }
    }
  }
  return px
}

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
