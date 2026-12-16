const $ = (id) => document.getElementById(id)
const send = (msg) => new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve))

async function load () {
  const { app, options } = await send({ type: 'status' })
  $('status').textContent = app ? `Connected ${app.version}` : 'Offline'
  $('status').classList.toggle('on', !!app)
  $('enabled').checked = options.enabled
  $('minSizeKB').value = options.minSizeKB
  $('skipExt').value = options.skipExt
  $('port').value = options.port
}

function save () {
  send({
    type: 'save',
    options: {
      enabled: $('enabled').checked,
      minSizeKB: Number($('minSizeKB').value) || 0,
      skipExt: $('skipExt').value,
      port: Number($('port').value) || 17788
    }
  }).then(load)
}

for (const id of ['enabled', 'minSizeKB', 'skipExt', 'port']) $(id).addEventListener('change', save)

$('sendPage').onclick = async () => {
  const r = await send({ type: 'send-page' })
  $('msg').textContent = r.error ? r.error : 'Sent to OSDM'
}
$('sendLinks').onclick = async () => {
  const r = await send({ type: 'send-links' })
  $('msg').textContent = r.error ? r.error : `Sent ${r.count} links to OSDM`
}
load()
