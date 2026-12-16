import { test } from 'node:test'
import assert from 'node:assert/strict'
import { StateDiffer } from '../src/main/state-diff.js'

test('sends full list first, then only changes and removals', () => {
  const d = new StateDiffer()
  const a = { id: 'a', downloaded: 1 }
  const b = { id: 'b', downloaded: 5 }
  const totals = { down: 0 }
  const first = d.diff([a, b], totals)
  assert.equal(first.full, true)
  assert.equal(first.items.length, 2)

  assert.equal(d.diff([a, b], totals), null, 'nothing changed -> nothing sent')

  const next = d.diff([{ id: 'a', downloaded: 2 }, b], totals)
  assert.deepEqual(next.changed.map((x) => x.id), ['a'])
  assert.deepEqual(next.removed, [])

  const gone = d.diff([{ id: 'a', downloaded: 2 }], { down: 10 })
  assert.deepEqual(gone.removed, ['b'])
  assert.equal(gone.changed.length, 0)
  assert.equal(gone.totals.down, 10)

  d.reset()
  assert.equal(d.diff([{ id: 'a', downloaded: 2 }], { down: 10 }).full, true)
})
