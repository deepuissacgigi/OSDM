/**
 * Turns full download-list snapshots into small patches for the window:
 * only rows whose data changed, plus ids that disappeared. A full list is
 * sent the first time and after the window was hidden (see `reset`).
 */
export class StateDiffer {
  constructor () {
    this.last = new Map() // id -> JSON of the row last sent
    this.needFull = true
  }

  reset () {
    this.needFull = true
  }

  /** Returns the message to send, or null if there is nothing new. */
  diff (items, totals) {
    if (this.needFull) {
      this.needFull = false
      this.last = new Map(items.map((i) => [i.id, JSON.stringify(i)]))
      this.lastTotals = JSON.stringify(totals)
      return { full: true, items, totals }
    }
    const changed = []
    const seen = new Set()
    for (const item of items) {
      seen.add(item.id)
      const json = JSON.stringify(item)
      if (this.last.get(item.id) !== json) {
        this.last.set(item.id, json)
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
    const totalsJson = JSON.stringify(totals)
    if (!changed.length && !removed.length && totalsJson === this.lastTotals) return null
    this.lastTotals = totalsJson
    return { full: false, changed, removed, totals }
  }
}
