const t = (key) => chrome.i18n.getMessage(key) || key
for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n)

const grant = document.getElementById('grant')
async function refresh () {
  const on = await chrome.permissions.contains({ origins: ['<all_urls>'] })
  grant.disabled = on
  document.getElementById('done').textContent = on ? t('welDone') : ''
}
grant.onclick = async () => {
  // Browsers ask for website access only in response to a click.
  await chrome.permissions.request({ origins: ['<all_urls>'] })
  refresh()
}
refresh()
