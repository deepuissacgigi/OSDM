import fs from 'node:fs'
import path from 'node:path'

/** Languages the interface is translated into. English is the source text. */
export const LANGUAGES = {
  en: 'English',
  de: 'Deutsch',
  es: 'Español',
  fr: 'Français',
  hi: 'हिन्दी',
  'pt-BR': 'Português (Brasil)',
  'zh-CN': '简体中文'
}

/** 'system' follows Windows' display language when we have it. */
export function resolveLanguage (setting, systemLocale = 'en') {
  if (setting && setting !== 'system' && LANGUAGES[setting]) return setting
  const loc = String(systemLocale || 'en')
  if (LANGUAGES[loc]) return loc
  const base = loc.split(/[-_]/)[0].toLowerCase()
  if (base === 'pt') return 'pt-BR'
  if (base === 'zh') return 'zh-CN'
  return LANGUAGES[base] ? base : 'en'
}

export function loadDictionary (dir, code) {
  if (!code || code === 'en') return {}
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, code + '.json'), 'utf8'))
  } catch {
    return {}
  }
}

const NUM = /\d+(?:[.,]\d+)?/g

/**
 * Look up a string. Numbers inside it are matched as {n}, so "3 active" uses
 * the "{n} active" entry and keeps its number.
 */
export function translate (dict, s) {
  if (!s) return s
  const hit = dict[s]
  if (hit) return hit
  if (!/\d/.test(s)) return s
  const nums = s.match(NUM)
  const pattern = dict[s.replace(NUM, '{n}')]
  if (!pattern) return s
  let k = 0
  return pattern.replace(/\{n\}/g, () => nums[k++] ?? '')
}
