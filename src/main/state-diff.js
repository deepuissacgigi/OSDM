/** True when two flat objects hold the same values. */
function sameFlat (a, b) {
  if (a === b) return true
  if (!a || !b) return false
  let n = 0
  for (const k in a) {
    if (a[k] !== b[k]) return false
    n++
  }
  for (const k in b) n--
  return n === 0
}

/**
 * Turns full download-list snapshots into small patches for the window:
 * only rows whose data changed, plus ids that disappeared. A full list is
 * sent the first time and after the window was hidden (see `reset`).
 * Rows are compared field by field (they are flat), which avoids building a JSON string per row
 * every half second.
 */
export class StateDiffer {
  constructor () {
    this.last = new Map() // id -> copy of the row last sent
    this.lastTotals = null
    this.needFull = true
  }

  reset () {
    this.needFull = true
    this.last = new Map() // nothing is kept while the window is hidden
  }

  /** Returns the message to send, or null if there is nothing new. */
  diff (items, totals) {
    if (this.needFull) {
      this.needFull = false
      this.last = new Map(items.map((i) => [i.id, { ...i }]))
      this.lastTotals = { ...totals }
      return { full: true, items, totals }
    }
    const changed = []
    const seen = new Set()
    for (const item of items) {
      seen.add(item.id)
      if (!sameFlat(this.last.get(item.id), item)) {
        this.last.set(item.id, { ...item })
        changed.push(item)
      }
    }
    const removed = []
    for (const id of this.last.keys()) {
      if (!seen.has(id)) {
        removed.push(id)
        this.last.delete(id)
      }
    }
    const totalsSame = sameFlat(this.lastTotals, totals)
    if (!changed.length && !removed.length && totalsSame) return null
    this.lastTotals = { ...totals }
    return { full: false, changed, removed, totals }
  }
}
