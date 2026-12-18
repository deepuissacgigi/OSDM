import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ActivityLog } from '../src/main/activity.js'

test('activity log keeps recent entries and survives a restart', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'osdm-act-')), 'activity.json')
  const a = new ActivityLog(file)
  const seen = []
  a.onEntry((e) => seen.push(e.kind))
  for (let n = 0; n < 520; n++) a.add('added', { id: 'x' + n, filename: `f${n}.bin` })
  a.add('failed', { id: 'y', url: 'https://example.com/a' }, 'HTTP 404')
  await a.save()
  assert.equal(seen.length, 521)
  const b = new ActivityLog(file)
  b.load()
  assert.equal(b.list().length, 500)
  const last = b.list().at(-1)
  assert.equal(last.kind, 'failed')
  assert.equal(last.name, 'a')
  assert.equal(last.text, 'HTTP 404')
  await b.clear()
  assert.equal(new ActivityLog(file).list().length, 0)
})
