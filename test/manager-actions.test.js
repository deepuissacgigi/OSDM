import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DownloadManager } from '../src/main/engine/manager.js'

const until = async (fn, ms = 10000) => {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 20))
  }
}

test('pause, resume, rename, redownload and remove', { timeout: 40000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'osdm-act-'))
  const data = Buffer.alloc(512 * 1024, 7)
  let open = false // while false, the server sends one byte and then waits
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Length': data.length })
    if (open) return res.end(data)
    res.write(data.subarray(0, 1))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${server.address().port}/file.bin`
  const mgr = new DownloadManager({ dataDir: path.join(tmp, 'data'), defaultDownloadDir: path.join(tmp, 'dl') })
  mgr.load()
  try {
    const { added } = mgr.add({ urls: url })
    const id = added[0].id || added[0]
    const item = () => mgr.get(id)
    await until(() => item().status === 'downloading')

    mgr.pause([id])
    await until(() => item().status === 'paused' && !mgr.tasks.has(id))

    assert.equal(mgr.refreshUrl(id, 'javascript:alert(1)'), false)
    assert.equal(mgr.refreshUrl(id, url + '?v=2'), true)

    open = true
    mgr.resume([id])
    await until(() => item().status === 'completed')

    assert.equal(await mgr.rename(id, 'renamed.bin'), null)
    assert.equal(path.basename(item().path), 'renamed.bin')
    assert.ok(fs.existsSync(item().path))

    await mgr.redownload(id)
    await until(() => item().status === 'completed')

    const file = item().path
    await mgr.remove([id], false)
    assert.equal(mgr.get(id), undefined)
    assert.ok(fs.existsSync(file), 'kept on disk unless asked')
  } finally {
    await mgr.shutdown()
    server.closeAllConnections()
    server.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
