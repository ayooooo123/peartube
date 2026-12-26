// The probe's own answer table and its self-checks. They live beside the probe so the probe stays inside the repo's
// line budget, and because both are part of the instrument rather than a measurement.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const BACKUP = 'kept-copies.json.bak'

// The instrument checks itself. A row is a result only when its fixture reached the state the row claims: the
// streamed film is the probe's own control, so each row states what must happen to it - reclaimed where the ledger
// is rebuilt from this device's own logs, kept where the ledger stays unknown and nothing may be deleted, and
// absent in the fixtures that hold no film at all. A probe that cannot detect its own failure reports artifacts as
// evidence, which is what the sparse row did when it passed while the streamed film was deleted.
export const FILM = {
  'both list files are directories (EISDIR)': 'reclaimed',
  'log without a referrer, both list files missing': 'reclaimed',
  'empty list, no backup': 'reclaimed',
  'sparse former log': 'reclaimed',
  'sparse former log, both list files missing': 'kept',
  'cut-short former log, both list files missing': 'kept',
  'guest store, both list files are directories': 'absent',
  'guest store, both list files missing, one unfinished job': 'absent',
  'empty primary list beside a whole backup, no job record': 'reclaimed',
  'empty primary list beside a whole backup, one unrelated unfinished job': 'reclaimed',
  'mkdir winner paused while a second opener saves and loses its list': 'absent'
}

// A fixture precondition that did not hold is a failed row, not a passed one: the row is reported with the reason.
export function backupIsWhole(dir) {
  const raw = readFileSync(join(dir, BACKUP), 'utf8')
  const list = JSON.parse(raw)
  if (!Array.isArray(list) || list.length === 0)
    throw new Error(`the backup is not whole (${raw.slice(0, 40)})`)
}

export function rowOk(row) {
  if (row.preconditionError) return false
  if (row.saved !== 3) return false
  const want = FILM[row.case] ?? 'reclaimed'
  if (want === 'absent') return row.controlBefore === 0
  if (want === 'kept') return row.controlBefore === 3 && row.control === 3
  return row.controlBefore === 3 && row.control === 0
}
