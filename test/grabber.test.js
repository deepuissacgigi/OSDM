import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyLinks, extractLinks, cookieHeaderFor } from '../src/main/grabber.js'

test('extracts links with text from a page and resolves relative addresses', () => {
  const html = `<html><head><base href="https://cdn.example.com/files/"></head><body>
    <a href="setup.exe">Get the <b>installer</b></a>
    <a href='../docs/guide.pdf?x=1&amp;y=2'>Guide</a>
    <a href=javascript:void(0)>no</a><a href="#top">top</a>
    <video src="/media/clip.mp4"></video><img src="pic.jpg" alt="A picture">
    <a href="magnet:?xt=urn:btih:abc&dn=Some+Thing">magnet</a></body></html>`
  const links = extractLinks(html, 'https://example.com/page')
  assert.deepEqual(links.map((l) => l.url), [
    'https://cdn.example.com/files/setup.exe',
    'https://cdn.example.com/docs/guide.pdf?x=1&y=2',
    'https://cdn.example.com/media/clip.mp4',
    'https://cdn.example.com/files/pic.jpg',
    'magnet:?xt=urn:btih:abc&dn=Some+Thing'
  ])
  assert.equal(links[0].text, 'Get the installer')
  assert.equal(links[3].text, 'A picture')
})

test('sorts links into types and skips duplicates', () => {
  const c = classifyLinks([
    { url: 'https://a.com/x/setup.exe' },
    'https://a.com/x/setup.exe',
    { url: 'https://a.com/about', text: 'About us' },
    { url: 'https://a.com/song.FLAC' },
    { url: 'https://a.com/f.torrent' },
    { url: 'magnet:?xt=urn:btih:abc&dn=Some+Thing' },
    { url: 'https://a.com/data.bin' }
  ])
  assert.deepEqual(c.map((l) => l.category), ['Programs', 'Pages', 'Music', 'Torrents', 'Torrents', 'Other'])
  assert.equal(c[1].name, 'About us')
  assert.equal(c[4].name, 'Some Thing')
})

test('builds a cookie header for one host from a browser cookie list', () => {
  const jar = [
    { domain: '.example.com', name: 'a', value: '1', hostOnly: false },
    { domain: 'www.example.com', name: 'b', value: '2', hostOnly: true },
    { domain: 'other.com', name: 'c', value: '3', hostOnly: true }
  ]
  assert.equal(cookieHeaderFor(jar, 'https://dl.example.com/f'), 'a=1')
  assert.equal(cookieHeaderFor(jar, 'https://www.example.com/f'), 'a=1; b=2')
  assert.equal(cookieHeaderFor(jar, 'https://nope.org/'), null)
})
