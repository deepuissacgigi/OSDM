// The logo, drawn in code (used for the icon files and the animated tray icon).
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

/**
 * Draws the logo as RGBA pixels. phase animates it: undefined/1 is the resting
 * logo; 0..1 slides the arrow in from outside the ring while it fades in.
 */
export function draw (size, phase = 1) {
  const e = 1 - (1 - Math.min(1, phase / 0.7)) ** 3 // ease out, done at 70% of the cycle
  const shift = 5 * (1 - e)
  const alpha = Math.min(1, phase / 0.3)
  const px = Buffer.alloc(size * size * 4)
  const s = size / 24
  const capAt = (th) => [RING.cx + RING.r * Math.sin(th), RING.cy - RING.r * Math.cos(th)]
  const capA = capAt(RING.at + RING.gap)
  const capB = capAt(RING.at - RING.gap)
  // The arrow comes in through the gap and ends at the centre of the ring.
  const out = [Math.sin(RING.at), -Math.cos(RING.at)]
  const start = [RING.cx + out[0] * (10.2 + shift), RING.cy + out[1] * (10.2 + shift)]
  const tip = [RING.cx - out[0] * (0.2 - shift), RING.cy - out[1] * (0.2 - shift)]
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
          if (arrow < 1.05) { r += (255 - r) * alpha; g += (255 - g) * alpha; b += (255 - b) * alpha }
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
