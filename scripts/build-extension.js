// Builds store packages of the browser extension:
//   dist/extension/osdm-extension-chrome-<version>.zip   (Chrome Web Store, Edge Add-ons, Opera)
//   dist/extension/osdm-extension-firefox-<version>.zip  (addons.mozilla.org)
//   dist/extension/firefox/                              (unpacked, for about:debugging)
// The version always follows package.json.
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const src = path.join(root, 'extension')
const out = path.join(root, 'dist', 'extension')
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

export const FIREFOX_ID = 'osdm@deepuissacgigi.github.io'

export function manifests () {
  const base = JSON.parse(fs.readFileSync(path.join(src, 'manifest.json'), 'utf8'))
  base.version = version
  const chrome = structuredClone(base)
  const firefox = structuredClone(base)
  // Firefox runs MV3 backgrounds as event pages, not service workers.
  firefox.background = { scripts: ['rules.js', 'background.js'] }
  // Firefox never shows the "allow all sites" prompt on its own and a download cannot be taken over without it
  // (sign-in cookies are needed), so there the permission is requested at install time instead of optionally.
  firefox.host_permissions = ['<all_urls>']
  delete firefox.optional_host_permissions
  firefox.browser_specific_settings = {
    gecko: {
      id: FIREFOX_ID,
      strict_min_version: '128.0',
      data_collection_permissions: { required: ['none'] }
    }
  }
  return { chrome, firefox }
}

function listFiles (dir, prefix = '') {
  const files = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name
    if (e.isDirectory()) files.push(...listFiles(path.join(dir, e.name), rel))
    else if (e.name !== 'manifest.json' && !e.name.startsWith('.')) files.push(rel)
  }
  return files.sort()
}

/** Minimal ZIP writer (deflate), enough for extension stores. */
export function makeZip (entries) {
  const locals = []
  const centrals = []
  let offset = 0
  // Fixed timestamp keeps builds reproducible: 2026-01-01 00:00.
  const dosTime = 0
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const deflated = zlib.deflateRawSync(data, { level: 9 })
    const crc = zlib.crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 names
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(dosTime, 10)
    local.writeUInt16LE(dosDate, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(deflated.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    locals.push(local, nameBuf, deflated)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt16LE(dosTime, 12)
    central.writeUInt16LE(dosDate, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(deflated.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuf)
    offset += 30 + nameBuf.length + deflated.length
  }
  const centralBuf = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, end])
}

function build () {
  fs.mkdirSync(out, { recursive: true })
  const files = listFiles(src)
  const m = manifests()
  for (const [browser, manifest] of Object.entries(m)) {
    const entries = [{ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) }]
    for (const f of files) entries.push({ name: f, data: fs.readFileSync(path.join(src, f)) })
    const file = path.join(out, `osdm-extension-${browser}-${version}.zip`)
    try {
      fs.writeFileSync(file, makeZip(entries))
      console.log(`${path.relative(root, file)}  (${entries.length} files)`)
    } catch (err) {
      // Another program (a browser or a virus scanner) can hold an old zip open on Windows; the unpacked copy below is what signing uses.
      console.warn(`could not write ${path.relative(root, file)}: ${err.code || err.message} - close whatever has it open to refresh it`)
    }
  }
  // Unpacked Firefox copy for testing in about:debugging.
  const ff = path.join(out, 'firefox')
  fs.mkdirSync(ff, { recursive: true })
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(ff, f)), { recursive: true })
    fs.copyFileSync(path.join(src, f), path.join(ff, f))
  }
  fs.writeFileSync(path.join(ff, 'manifest.json'), JSON.stringify(m.firefox, null, 2))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) build()
