// Pure helpers shared by the background script and the tests. No browser APIs in here.
const OSDMRules = (() => {
  const list = (text) => String(text || '').split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean)

  function extOf (nameOrUrl) {
    const clean = String(nameOrUrl || '').split(/[?#]/)[0]
    const base = clean.split(/[\\/]/).pop() || ''
    return base.includes('.') ? base.split('.').pop().toLowerCase() : ''
  }

  /** True when `host` is one of the listed sites or a sub-domain of one. */
  function hostListed (sites, host) {
    const h = String(host || '').toLowerCase()
    return list(sites).some((s) => {
      const d = s.replace(/^https?:\/\//, '').replace(/^\*?\./, '').replace(/[/:].*$/, '')
      return d && (h === d || h.endsWith('.' + d))
    })
  }

  /**
   * Decide whether the app should take a browser download.
   * opts: { minSizeKB, skipExt, onlyExt, skipSites }; item: { url, filename, fileSize }
   * Returns { take: boolean, why: string }.
   */
  function shouldTake (opts, item) {
    let host = ''
    try { host = new URL(item.url).hostname } catch { return { take: false, why: 'bad-url' } }
    if (hostListed(opts.skipSites, host)) return { take: false, why: 'site' }
    const ext = extOf(item.filename) || extOf(item.url)
    const only = list(opts.onlyExt).map((x) => x.replace(/^\./, ''))
    const skip = list(opts.skipExt).map((x) => x.replace(/^\./, ''))
    if (skip.includes(ext)) return { take: false, why: 'type' }
    if (only.length && !only.includes(ext)) return { take: false, why: 'type' }
    const size = Number(item.fileSize) || 0
    if (opts.minSizeKB > 0 && size > 0 && size < opts.minSizeKB * 1024) return { take: false, why: 'size' }
    return { take: true, why: '' }
  }

  /** Read the variants of an HLS master playlist. Returns [] for a media playlist. */
  function parseHls (text, baseUrl) {
    const lines = String(text || '').split(/\r?\n/)
    const out = []
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]
      if (!l.startsWith('#EXT-X-STREAM-INF:')) continue
      let next = ''
      for (let j = i + 1; j < lines.length; j++) { if (lines[j] && !lines[j].startsWith('#')) { next = lines[j].trim(); break } }
      if (!next) continue
      const res = /RESOLUTION=(\d+)x(\d+)/i.exec(l)
      const bw = /(?:^|[:,])BANDWIDTH=(\d+)/i.exec(l)
      let url = next
      try { url = new URL(next, baseUrl).href } catch { continue }
      const height = res ? Number(res[2]) : 0
      const bandwidth = bw ? Number(bw[1]) : 0
      out.push({ url, height, bandwidth, label: height ? `${height}p` : bandwidth ? `${Math.round(bandwidth / 1000)} kbps` : 'stream' })
    }
    // Best first, one entry per label.
    out.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth))
    const seen = new Set()
    return out.filter((v) => (seen.has(v.label) ? false : seen.add(v.label)))
  }

  /** Total length in seconds of an HLS media playlist (0 for a master playlist). */
  function hlsDuration (text) {
    let t = 0
    for (const m of String(text || '').matchAll(/#EXTINF:([\d.]+)/g)) t += Number(m[1]) || 0
    return Math.round(t)
  }

  // Links to single videos on the big video sites (used by "Pick videos on this page").
  const VIDEO_LINK = [
    /^https?:\/\/(www\.|m\.)?youtube\.com\/(watch\?(.*&)?v=|shorts\/|live\/)/i,
    /^https?:\/\/youtu\.be\/[\w-]+/i,
    /^https?:\/\/(www\.)?vimeo\.com\/\d+/i,
    /^https?:\/\/(www\.)?dailymotion\.com\/video\//i,
    /^https?:\/\/(www\.)?twitch\.tv\/(videos\/\d+|[\w]+\/clip\/)/i,
    /^https?:\/\/clips\.twitch\.tv\//i,
    /^https?:\/\/(www\.)?tiktok\.com\/@[^/]+\/video\/\d+/i,
    /^https?:\/\/(www\.)?bilibili\.com\/video\//i,
    /^https?:\/\/(www\.)?rumble\.com\/v[\w-]+/i,
    /^https?:\/\/(www\.)?(x|twitter)\.com\/[^/]+\/status\/\d+/i,
    /^https?:\/\/(www\.)?facebook\.com\/(watch|[^/]+\/videos)\//i,
    /^https?:\/\/(www\.)?reddit\.com\/r\/[^/]+\/comments\//i,
    /^https?:\/\/streamable\.com\/\w+/i
  ]
  const isVideoLink = (url) => VIDEO_LINK.some((r) => r.test(String(url || '')))

  /** Quality tiers worth offering for a video whose tallest format is `maxHeight`. */
  function qualityTiers (maxHeight) {
    const tiers = [2160, 1080, 720, 480]
    return tiers.filter((t) => !maxHeight || t <= Math.max(maxHeight, 480) || t === 480)
  }

  return { list, extOf, hostListed, shouldTake, parseHls, hlsDuration, isVideoLink, qualityTiers }
})()

if (typeof module !== 'undefined' && module.exports) module.exports = OSDMRules
