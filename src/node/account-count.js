// How many records the account holds. Every row is counted once, then only the rows that differ from the view counted
// last. It keeps that view and a number, never an opened record.
import b4a from 'b4a'

const ROWS = { gte: b4a.from('a/'), lt: b4a.from('a/\xff') }

export function createRecordCounter() {
  let counted = null
  let epoch = 0

  // After a close, and after a landing: the new rows may not be on this device yet, and only a full walk fetches ahead.
  function reset() {
    counted = null
    epoch++
  }

  async function count(bee) {
    const started = epoch
    const last = counted
    const view = bee.view.snapshot()
    let rows = 0
    if (last) {
      rows = last.rows
      try {
        for await (const { left, right } of view.createDiffStream(last.view, ROWS)) {
          if (!right) rows++
          else if (!left) rows--
        }
      } catch (err) {
        counted = null // the next count walks every row
        throw err
      }
    } else {
      for await (const _ of view.createReadStream(ROWS)) rows++
    }
    if (epoch === started) counted = { view, rows }
    return rows
  }

  return { count, reset }
}
