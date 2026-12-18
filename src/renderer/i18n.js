/* Interface translation for the app's windows.
 * The page is written in English; once the dictionary arrives, text nodes and
 * the title / placeholder / aria-label attributes are swapped for their
 * translation, and a MutationObserver does the same for everything drawn later.
 * Elements with the class "no-i18n" (file names, paths) are left alone. */
;(function () {
  let dict = {}
  let active = false
  const NUM = /\d+(?:[.,]\d+)?/g
  const ATTRS = ['title', 'placeholder', 'aria-label']
  const SKIP = 'script, style, code, textarea, .no-i18n, .fn, .path, .act-name, .tname, .mname'

  function t (s) {
    if (!active || !s) return s
    const hit = dict[s]
    if (hit) return hit
    if (!/\d/.test(s)) return s
    const nums = s.match(NUM)
    const pattern = dict[s.replace(NUM, '{n}')]
    if (!pattern) return s
    let k = 0
    return pattern.replace(/\{n\}/g, () => nums[k++] ?? '')
  }

  function textNode (n) {
    const raw = n.nodeValue
    const s = raw.trim()
    if (!s || !/[A-Za-z]/.test(s)) return
    const p = n.parentElement
    if (!p || p.closest(SKIP)) return
    const out = t(s)
    if (out !== s) n.nodeValue = raw.replace(s, out)
  }

  function element (el) {
    if (el.closest(SKIP)) return
    for (const a of ATTRS) {
      const v = el.getAttribute(a)
      if (v) { const out = t(v); if (out !== v) el.setAttribute(a, out) }
    }
  }

  function tree (root) {
    if (!active || !root) return
    if (root.nodeType === 3) return textNode(root)
    if (root.nodeType !== 1) return
    element(root)
    for (const el of root.querySelectorAll('[title], [placeholder], [aria-label]')) element(el)
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let n
    while ((n = w.nextNode())) textNode(n)
  }

  const observer = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'characterData') textNode(r.target)
      else if (r.type === 'attributes') element(r.target)
      else for (const n of r.addedNodes) tree(n)
    }
  })

  window.osdmI18n = {
    t,
    get lang () { return dict.__lang || 'en' },
    /** Apply a dictionary (from the main process) to the page and keep it applied. */
    start (d) {
      dict = d || {}
      active = Object.keys(dict).length > 1
      document.documentElement.lang = dict.__lang || 'en'
      if (!active) return
      tree(document.body)
      document.title = t(document.title)
      observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS })
    }
  }
})()
