import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LANGUAGES, resolveLanguage, loadDictionary, translate } from '../src/main/i18n.js'

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'locales')
const slots = (s) => (s.match(/\{n\}/g) || []).length

test('every language has the same entries and placeholders', () => {
  const codes = Object.keys(LANGUAGES).filter((c) => c !== 'en')
  const base = loadDictionary(dir, 'es')
  assert.ok(Object.keys(base).length > 200)
  for (const c of codes) {
    assert.ok(fs.existsSync(path.join(dir, c + '.json')), `${c}.json exists`)
    const d = loadDictionary(dir, c)
    assert.equal(d.__lang, c)
    assert.deepEqual(Object.keys(d).sort(), Object.keys(base).sort(), `${c} has the same keys as es`)
    for (const [k, v] of Object.entries(d)) {
      assert.ok(typeof v === 'string' && v.trim(), `${c}: "${k}" is translated`)
      assert.equal(slots(v), slots(k), `${c}: "${k}" keeps its {n}`)
    }
  }
})

test('lookup, number patterns and language choice', () => {
  const d = loadDictionary(dir, 'de')
  assert.equal(translate(d, 'Pause all'), 'Alle pausieren')
  assert.equal(translate(d, '3 active'), '3 aktiv')
  assert.equal(translate(d, 'Retry 2 of 5'), 'Versuch 2 von 5')
  assert.equal(translate(d, '12.5 GB free'), '12.5 GB frei')
  assert.equal(translate(d, 'not a known string'), 'not a known string')
  assert.equal(resolveLanguage('system', 'pt-PT'), 'pt-BR')
  assert.equal(resolveLanguage('system', 'zh-TW'), 'zh-CN')
  assert.equal(resolveLanguage('system', 'ml'), 'en')
  assert.equal(resolveLanguage('fr', 'de'), 'fr')
  assert.deepEqual(loadDictionary(dir, 'en'), {})
})
