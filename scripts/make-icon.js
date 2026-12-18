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

// The mark: a ring left open at the top ("open source") with the download arrow
// dropping through the gap into its centre, on a deep navy tile.
const RING = { cx: 12, cy: 12.4, r: 7.4, w: 2.3, gap: 0.46, at: 0.78 } // gap: half-angle, at: its direction (radians clockwise from top)
const hex = (h) => [(h >> 16) & 255, (h >> 8) & 255, h & 255]
const mix = (c1, c2, t) => c1.map((v, i) => v + (c2[i] - v) * clamp(t))
const STOPS = [hex(0x22d3ee), hex(0x3b82f6), hex(0xa855f7)] // cyan -> blue -> violet

function ringColor (t) {
  return t < 0.5 ? mix(STOPS[0], STOPS[1], t * 2) : mix(STOPS[1], STOPS[2], (t - 0.5) * 2)
}

function draw (size) {
  const px = Buffer.alloc(size * size * 4)
  const s = size / 24
  const capAt = (th) => [RING.cx + RING.r * Math.sin(th), RING.cy - RING.r * Math.cos(th)]
  const capA = capAt(RING.at + RING.gap)
  const capB = capAt(RING.at - RING.gap)
  // The arrow comes in through the gap and ends at the centre of the ring.
  const out = [Math.sin(RING.at), -Math.cos(RING.at)]
  const start = [RING.cx + out[0] * 10.2, RING.cy + out[1] * 10.2]
  const tip = [RING.cx - out[0] * 0.2, RING.cy - out[1] * 0.2]
  const rot = (v, th) => [v[0] * Math.cos(th) - v[1] * Math.sin(th), v[0] * Math.sin(th) + v[1] * Math.cos(th)]
  const back = [out[0], out[1]] // pointing away from the centre
  const h1 = rot(back, 0.72)
  const h2 = rot(back, -0.72)
  const wing1 = [tip[0] + h1[0] * 4, tip[1] + h1[1] * 4]
  const wing2 = [tip[0] + h2[0] * 4, tip[1] + h2[1] * 4]
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      let a = 0; let wr = 0; let wg = 0; let wb = 0
      for (let sy = 0; sy < 3; sy++) {
        for (let sx = 0; sx < 3; sx++) {
          const x = (i + (sx + 0.5) / 3) / s
          const y = (j + (sy + 0.5) / 3) / s
          if (sdRoundRect(x, y, 12, 12, 11, 11, 6.2) > 0) continue
          // tile: deep navy with a soft lift towards the top-left
          const t = (x + y) / 48
          let [r, g, b] = mix(hex(0x1c2a63), hex(0x0a0f24), t * 1.1)
          // ring, open at the top
          const dx = x - RING.cx; const dy = y - RING.cy
          const ang = Math.atan2(dx, -dy) // 0 at top, clockwise
          let off = ang - RING.at
          off = Math.atan2(Math.sin(off), Math.cos(off))
          const inGap = Math.abs(off) < RING.gap
          let d = inGap ? Infinity : Math.abs(Math.hypot(dx, dy) - RING.r) - RING.w / 2
          d = Math.min(d, Math.hypot(x - capA[0], y - capA[1]) - RING.w / 2, Math.hypot(x - capB[0], y - capB[1]) - RING.w / 2)
          if (d < 0) {
            const u = (((ang - RING.at) / (2 * Math.PI)) % 1 + 1) % 1 // gradient sweeps round the ring from the gap
            ;[r, g, b] = ringColor(u)
          }
          // arrow: from above the ring, through the gap, into the centre
          const arrow = Math.min(
            sdSegment(x, y, start[0], start[1], tip[0], tip[1]),
            sdSegment(x, y, tip[0], tip[1], wing1[0], wing1[1]),
            sdSegment(x, y, tip[0], tip[1], wing2[0], wing2[1])
          )
          if (arrow < 1.05) { r = 255; g = 255; b = 255 }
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
