// What the download prompt shows, and what it adds when accepted. No Electron here, so it can be tested.
import path from 'node:path'
import { filenameFromUrl, isHttpUrl, isMagnet } from './engine/util.js'
import { isMediaSite, isStreamUrl } from './engine/media-download.js'

/** True when there is something to ask about; an empty request opens the full Add dialog instead. */
export const hasTarget = (data) => !!(data?.torrentPath || data?.urls?.length)

/** The short description shown on the card. */
export function describePrompt (data) {
  const urls = data.urls || []
  if (data.torrentPath) return { kind: 'torrent', name: path.basename(data.torrentPath), from: 'Torrent file', size: 0 }
  if (urls.length > 1) return { kind: 'many', name: `${urls.length} links`, from: hostOf(urls[0]), size: 0 }
  const url = urls[0]
  if (isMagnet(url)) {
    const dn = /[?&]dn=([^&]+)/.exec(url)
    let name = 'Magnet link'
    try { if (dn) name = decodeURIComponent(dn[1].replace(/\+/g, ' ')) } catch { /* keep the generic name */ }
    return { kind: 'torrent', name, from: 'Magnet link', size: 0 }
  }
  const video = !!data.media || isMediaSite(url) || isStreamUrl(url)
  return {
    kind: video ? 'video' : 'file',
    name: data.filename || (video && data.title) || filenameFromUrl(url) || url,
    from: hostOf(url),
    size: Number(data.fileSize) || 0
  }
}

function hostOf (url) {
  try { return new URL(url).hostname } catch { return '' }
}

/** Options for manager.add, matching what the Add dialog would send. */
export function addOptions (data, { start, dir, allowDuplicate = false } = {}, settings = {}) {
  const url = data.urls?.[0] || ''
  const opts = {
    urls: data.torrentPath ? [] : data.urls,
    torrentPath: data.torrentPath || null,
    dir: dir || data.dir || null,
    filename: data.filename || null,
    referer: data.referer || null,
    cookies: data.cookies || null,
    cookieJar: data.cookieJar || null,
    title: data.title || null,
    speedLimit: data.speedLimit || 0,
    start,
    allowDuplicate
  }
  if (data.userAgent) opts.headers = { 'User-Agent': data.userAgent }
  const video = data.media || (data.urls?.length === 1 && isHttpUrl(url) && isMediaSite(url))
  if (video) opts.media = { quality: data.media?.quality || settings.mediaQuality || 'best', playlist: !!data.media?.playlist, subtitles: !!data.media?.subtitles }
  else if (!(data.urls?.length === 1 && isStreamUrl(url))) opts.forceHttp = true
  return opts
}
