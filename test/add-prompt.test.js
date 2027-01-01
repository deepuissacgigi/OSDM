import { test } from 'node:test'
import assert from 'node:assert/strict'
import { describePrompt, addOptions, hasTarget } from '../src/main/add-prompt-model.js'

test('an empty request is not a prompt', () => {
  assert.equal(hasTarget({}), false)
  assert.equal(hasTarget({ urls: [] }), false)
  assert.equal(hasTarget({ torrentPath: 'a.torrent' }), true)
})

test('describes files, videos, magnets, torrent files and batches', () => {
  assert.deepEqual(describePrompt({ urls: ['https://a.test/x/setup.exe'], fileSize: 10 }), { kind: 'file', name: 'setup.exe', from: 'a.test', size: 10 })
  assert.equal(describePrompt({ urls: ['https://youtu.be/x'], title: 'Clip' }).kind, 'video')
  assert.equal(describePrompt({ urls: ['magnet:?xt=urn:btih:abc&dn=My+Film'] }).name, 'My Film')
  assert.equal(describePrompt({ urls: ['magnet:?xt=urn:btih:abc&dn=%E0%A4%A'] }).name, 'Magnet link')
  assert.equal(describePrompt({ torrentPath: 'C:/d/a.torrent' }).kind, 'torrent')
  assert.equal(describePrompt({ urls: ['https://a.test/1', 'https://a.test/2'] }).name, '2 links')
})

test('accepting adds the same options the dialog would', () => {
  const o = addOptions({ urls: ['https://a.test/f.zip'], referer: 'https://a.test/', userAgent: 'UA' }, { start: 'paused', dir: 'D:/x' })
  assert.equal(o.start, 'paused')
  assert.equal(o.dir, 'D:/x')
  assert.equal(o.forceHttp, true)
  assert.equal(o.headers['User-Agent'], 'UA')
  const v = addOptions({ urls: ['https://youtu.be/x'] }, { start: 'now' }, { mediaQuality: '720' })
  assert.equal(v.media.quality, '720')
  assert.equal(v.forceHttp, undefined)
  assert.equal(addOptions({ urls: ['https://a.test/live.m3u8'] }, { start: 'now' }).forceHttp, undefined)
})
