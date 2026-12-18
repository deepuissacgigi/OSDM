import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { IntegrationServer, cleanAddRequest, sameSecret } from '../src/main/integration.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ext = path.join(root, 'extension')
const rules = vm.runInNewContext(fs.readFileSync(path.join(ext, 'rules.js'), 'utf8') + '\nOSDMRules', { URL })

test('download rules: sites, file types and size', () => {
  const take = (opts, item) => rules.shouldTake({ minSizeKB: 0, skipExt: '', onlyExt: '', skipSites: '', ...opts }, item).take
  assert.equal(take({}, { url: 'https://a.com/x.zip', filename: 'x.zip' }), true)
  assert.equal(take({ skipExt: 'jpg, png' }, { url: 'https://a.com/p.PNG', filename: 'p.png' }), false)
  assert.equal(take({ onlyExt: '.zip .iso' }, { url: 'https://a.com/x.pdf', filename: 'x.pdf' }), false)
  assert.equal(take({ onlyExt: 'zip' }, { url: 'https://a.com/x.zip' }), true)
  assert.equal(take({ skipSites: 'example.com' }, { url: 'https://cdn.example.com/x.zip' }), false)
  assert.equal(take({ skipSites: 'example.com' }, { url: 'https://notexample.com/x.zip' }), true)
  assert.equal(take({ minSizeKB: 100 }, { url: 'https://a.com/x.zip', fileSize: 5000 }), false)
  assert.equal(take({ minSizeKB: 100 }, { url: 'https://a.com/x.zip', fileSize: 0 }), true) // unknown size: take it
  assert.equal(take({}, { url: 'not a url' }), false)
})

test('HLS master playlists list their qualities, best first', () => {
  const text = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlow/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080\nhttps://cdn.example/hd.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720\nmid.m3u8\n'
  const v = rules.parseHls(text, 'https://site.example/v/master.m3u8')
  assert.deepEqual([...v.map((x) => x.label)], ['1080p', '720p', '360p'])
  assert.equal(v[0].url, 'https://cdn.example/hd.m3u8')
  assert.equal(v[2].url, 'https://site.example/v/low/index.m3u8')
  assert.equal(rules.parseHls('#EXTM3U\n#EXTINF:4.0,\na.ts\n#EXTINF:5.5,\nb.ts\n', 'https://x/y.m3u8').length, 0)
  assert.equal(rules.hlsDuration('#EXTINF:4.0,\na.ts\n#EXTINF:5.5,\nb.ts'), 10)
})

test('video links on big sites are recognised, other links are not', () => {
  assert.equal(rules.isVideoLink('https://www.youtube.com/watch?v=abc123'), true)
  assert.equal(rules.isVideoLink('https://www.youtube.com/channel/UC1'), false)
  assert.equal(rules.isVideoLink('https://youtu.be/abc'), true)
  assert.equal(rules.isVideoLink('https://vimeo.com/12345'), true)
  assert.equal(rules.isVideoLink('https://example.com/file.zip'), false)
  assert.deepEqual([...rules.qualityTiers(1080)], [1080, 720, 480])
  assert.deepEqual([...rules.qualityTiers(360)], [480])
})

test('extension locales have the same messages and placeholders as English', () => {
  const dir = path.join(ext, '_locales')
  const en = JSON.parse(fs.readFileSync(path.join(dir, 'en', 'messages.json'), 'utf8'))
  const langs = fs.readdirSync(dir).filter((d) => d !== 'en')
  assert.ok(langs.length >= 6)
  for (const lang of langs) {
    const m = JSON.parse(fs.readFileSync(path.join(dir, lang, 'messages.json'), 'utf8'))
    assert.deepEqual(Object.keys(m).sort(), Object.keys(en).sort(), lang)
    for (const [k, v] of Object.entries(m)) {
      const refs = (s) => [...s.matchAll(/\$P(\d)\$/g)].map((x) => x[1]).sort().join()
      assert.equal(refs(v.message), refs(en[k].message), `${lang}.${k}`)
    }
  }
})

test('every message and file the extension uses exists', () => {
  const en = JSON.parse(fs.readFileSync(path.join(ext, '_locales', 'en', 'messages.json'), 'utf8'))
  const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'))
  for (const m of JSON.stringify(manifest).matchAll(/__MSG_(\w+)__/g)) assert.ok(en[m[1]], 'manifest uses ' + m[1])
  const used = new Set()
  for (const f of ['background.js', 'popup.js', 'welcome.js', 'content.js']) {
    const src = fs.readFileSync(path.join(ext, f), 'utf8')
    for (const m of src.matchAll(/\bt\('(\w+)'/g)) used.add(m[1])
    for (const m of src.matchAll(/getMessage\('(\w+)'/g)) used.add(m[1])
  }
  for (const f of ['popup.html', 'welcome.html']) {
    for (const m of fs.readFileSync(path.join(ext, f), 'utf8').matchAll(/data-i18n="(\w+)"/g)) used.add(m[1])
  }
  for (const k of used) assert.ok(en[k], 'message missing: ' + k)
  for (const file of [manifest.background.service_worker, manifest.action.default_popup, 'rules.js', 'welcome.html']) assert.ok(fs.existsSync(path.join(ext, file)), file)
  assert.ok(!manifest.content_scripts, 'content scripts are registered after the user grants site access')
  assert.ok(manifest.optional_host_permissions.includes('<all_urls>'))
  assert.ok(!manifest.host_permissions.includes('<all_urls>'))
})

test('add requests are cleaned: unknown fields dropped, media options validated', () => {
  const r = cleanAddRequest({ urls: ['https://a.com/x', 'javascript:alert(1)'], start: 'bogus', category: 'Video', speedLimit: -5, direct: true, mediaOptions: { quality: '1080', subtitles: true, evil: 1 }, extra: 'x' })
  assert.deepEqual(r.urls, ['https://a.com/x'])
  assert.equal(r.start, null)
  assert.equal(r.speedLimit, 0)
  assert.equal(r.direct, true)
  assert.deepEqual(r.media, { quality: '1080', subtitles: true, playlist: false, thumbnail: false })
  assert.equal('extra' in r, false)
  assert.equal(cleanAddRequest({ urls: ['https://a.com/x'], mediaOptions: { quality: 'rm -rf' } }).media.quality, undefined)
  assert.equal(sameSecret('abc', 'abc'), true)
  assert.equal(sameSecret('abc', 'abd'), false)
  assert.equal(sameSecret('', ''), false)
})

function call (port, method, pathname, { origin = 'chrome-extension://abcdef', token, body, host } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'X-OSDM': '1', Host: host || `127.0.0.1:${port}` }
    if (origin) headers.Origin = origin
    if (token) headers['X-OSDM-Token'] = token
    const data = body ? JSON.stringify(body) : null
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data) }
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers }, (res) => {
      let out = ''
      res.on('data', (c) => { out += c })
      res.on('end', () => resolve({ status: res.statusCode, json: out ? JSON.parse(out) : null }))
    })
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

test('integration server: pairing, token checks and the live list', async () => {
  const added = []
  const actions = []
  let paired = 0
  const port = 20000 + Math.floor(Math.random() * 20000)
  const server = new IntegrationServer({
    port,
    version: '9.9.9',
    onAdd: async (req) => { added.push(req); return { added: ['x'] } },
    onPair: async () => { paired++; return 'secret-token' },
    onList: () => ({ items: [{ id: 'a', name: 'f.zip' }], totals: { active: 1 } }),
    onAction: (action, id) => { actions.push([action, id]); return action === 'pause' },
    onOptions: () => ({ categories: ['Video'] }),
    onFormats: async () => ({ heights: [1080, 720] }),
    getToken: () => 'secret-token',
    requireToken: () => true
  })
  assert.equal(await server.start(), true)
  try {
    // ping is open, but only says "paired" to a browser that holds the token
    assert.deepEqual((await call(port, 'GET', '/ping')).json, { app: 'OSDM', version: '9.9.9', paired: false, pairing: true })
    assert.equal((await call(port, 'GET', '/ping', { token: 'secret-token' })).json.paired, true)
    // no token: refused, and told to pair
    assert.equal((await call(port, 'POST', '/add', { body: { urls: ['https://a.com/x'] } })).status, 401)
    assert.equal((await call(port, 'GET', '/downloads')).status, 401)
    // a web page (its own Origin) never gets in
    assert.equal((await call(port, 'POST', '/add', { origin: 'https://evil.example', token: 'secret-token', body: { urls: ['https://a.com/x'] } })).status, 403)
    assert.equal((await call(port, 'POST', '/pair', { origin: 'https://evil.example' })).status, 403)
    assert.equal(paired, 0)
    // wrong host header (DNS rebinding)
    assert.equal((await call(port, 'GET', '/ping', { host: 'evil.example' })).status, 403)
    // pairing hands out the token
    const p = await call(port, 'POST', '/pair', { body: {} })
    assert.equal(p.json.token, 'secret-token')
    // with the token everything works
    const ok = await call(port, 'POST', '/add', { token: 'secret-token', body: { urls: ['https://a.com/x'], category: 'Video', direct: true } })
    assert.equal(ok.status, 200)
    assert.equal(added[0].category, 'Video')
    assert.equal((await call(port, 'GET', '/downloads', { token: 'secret-token', origin: '' })).json.totals.active, 1) // Origin may be missing on a GET
    assert.equal((await call(port, 'POST', '/action', { token: 'secret-token', body: { action: 'pause', id: 'a' } })).status, 200)
    assert.equal((await call(port, 'POST', '/action', { token: 'secret-token', body: { action: 'nope', id: 'a' } })).status, 400)
    assert.deepEqual(actions, [['pause', 'a'], ['nope', 'a']])
    assert.deepEqual((await call(port, 'POST', '/formats', { token: 'secret-token', body: { url: 'https://youtu.be/x' } })).json.heights, [1080, 720])
    assert.equal((await call(port, 'POST', '/formats', { token: 'secret-token', body: { url: 'file:///etc/passwd' } })).status, 400)
  } finally { server.stop() }
})
