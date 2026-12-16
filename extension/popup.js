const $ = (id) => document.getElementById(id)
const send = (msg) => new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve))

const fmtSize = (n) => {
  if (!n) return ''
  const u = ['B', 'KB', 'MB', 'GB']
  let i = 0
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++ }
  return `${n.toFixed(n < 10 && i ? 1 : 0)} ${u[i]}`
}

function nameOf (url) {
  try {
    const u = new URL(url)
    return decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || u.hostname)
  } catch { return url }
}

function showMsg (r, ok) {
  $('msg').textContent = r?.error ? r.error : ok
}

async function load () {
  const { app, options, media, mediaSite, access } = await send({ type: 'status' })
  $('status').textContent = app ? `Connected · ${app.version}` : 'App not running'
  $('status').classList.toggle('on', !!app)
  $('access').style.display = access ? 'none' : 'block'
  $('enabled').checked = options.enabled
  $('videoButton').checked = options.videoButton
  $('minSizeKB').value = options.minSizeKB
  $('skipExt').value = options.skipExt
  $('port').value = options.port

  const list = $('media')
  list.textContent = ''
  for (const m of media) {
    const li = document.createElement('li')
    const info = document.createElement('div')
    info.className = 'info'
    const name = document.createElement('span')
    name.className = 'name'
    name.textContent = nameOf(m.url)
    name.title = m.url
    const meta = document.createElement('small')
    const tag = document.createElement('span')
    tag.className = 'tag'
    tag.textContent = m.kind === 'hls' ? 'HLS stream' : m.kind === 'dash' ? 'DASH stream' : (m.mime || 'file').split('/').pop().toUpperCase()
    meta.append(tag, ' ', fmtSize(m.size))
    info.append(name, meta)
    const b = document.createElement('button')
    b.textContent = 'Download'
    b.onclick = async () => showMsg(await send({ type: 'send-media', item: m }), 'Sent to the app')
    li.append(info, b)
    list.append(li)
  }
  $('noMedia').style.display = media.length ? 'none' : 'block'
  $('noMedia').textContent = mediaSite
    ? 'This is a supported video site: use the button below for the best quality.'
    : 'No videos detected yet. Start playing the video, then open this again.'
}

function save () {
  send({
    type: 'save',
    options: {
      enabled: $('enabled').checked,
      videoButton: $('videoButton').checked,
      minSizeKB: Number($('minSizeKB').value) || 0,
      skipExt: $('skipExt').value,
      port: Number($('port').value) || 17788
    }
  }).then(load)
}

for (const id of ['enabled', 'videoButton', 'minSizeKB', 'skipExt', 'port']) $(id).addEventListener('change', save)

$('grant').onclick = async () => {
  // Firefox asks for website access separately from installing.
  const ok = await chrome.permissions.request({ origins: ['<all_urls>'] })
  if (ok) load()
}
$('sendPage').onclick = async () => showMsg(await send({ type: 'send-page' }), 'Sent to the app')
$('sendLinks').onclick = async () => {
  const r = await send({ type: 'send-links' })
  showMsg(r, `Sent ${r?.count} links — choose which to download in the app`)
}
load()
