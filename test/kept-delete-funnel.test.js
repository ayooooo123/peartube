import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BLOBS = join(ROOT, 'src/node/blobs.js')
const source = readFileSync(BLOBS, 'utf8')

function jsFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return jsFiles(path)
    return entry.name.endsWith('.js') ? [path] : []
  })
}

// WHAT THIS FILE PROVES, and what it does not.
//
// It proves, by reading the source, that inside blobs.js the only removal body is clearBlobHex, that every caller of
// clearBlobHex settles the ledger first, that no other source file calls a blob removal, and that the refusal for an
// unknown ledger sits inside that one body.
//
// It does NOT prove that nothing else REACHES a purge. That is a reachability property, and a same-file check cannot
// express it. Known doors that reach deletion without the shared read, all of them other changes' defects and none of
// them fixed here:
//   - victim.purge() in the retry that the boot replay, an ordinary Clear Cache and a revoke all share. It consults
//     no ledger, so a failed read of the list is treated as an empty one and the saved core is purged.
//   - keepBlobsHex is not passed into that retry, so even a readable list does not protect a copy there.
//   - the bulk delete path unsets keepCopy without verifying ownership, which removes the very hold this guard reads.
//   - two further paths found in review of the same area.
// The honest evidence for reachability is a probe row per door at run time, and those rows belong to those changes.
// This file is a floor, not a ceiling. The repo-wide ratchet over every deletion door is a separate change, because
// it guards all of them rather than the kept-copies read this PR fixes; it is not asserted here.
test('every deletion in blobs.js goes through the one that settles the ledger first', () => {
  const definition = source.indexOf('async function clearBlobHex(')
  assert.ok(definition >= 0, 'clearBlobHex is defined in blobs.js')

  const calls = [...source.matchAll(/clearBlobHex\(/g)].map((m) => m.index)
  assert.equal(
    calls.length,
    3,
    'clearBlobHex: one definition and exactly two call sites (Clear Cache and the automatic ceiling). A new caller must be routed through the shared read, not added beside it.'
  )

  for (const at of calls) {
    // The definition's own `clearBlobHex(` is not a call site: the index of the name differs from the index of the
    // `async function` that declares it.
    if (source.slice(Math.max(0, at - 20), at).includes('function ')) continue
    const settled = source.lastIndexOf('await settleKept()', at)
    assert.ok(
      settled >= 0,
      'a clearBlobHex call site settles the ledger before it removes anything'
    )
    // The settle and the removal must be in the same function: a column-zero brace between them would mean the call
    // sits outside the body that settled.
    const between = source.slice(settled, at)
    assert.ok(!/^}/m.test(between), 'the settle and the removal sit in the same function')
  }
})

test('no other source file removes a blob', () => {
  const offenders = []
  for (const path of jsFiles(join(ROOT, 'src'))) {
    if (path === BLOBS) continue
    const text = readFileSync(path, 'utf8')
    for (const name of ['clearBlobHex', 'removeBlob', 'deleteBlob']) {
      if (text.includes(name)) offenders.push(`${path.slice(ROOT.length)}: ${name}`)
    }
  }
  assert.deepEqual(offenders, [], 'a removal outside blobs.js is a second door into the same loss')
})

test('the removal body refuses while the ledger is unknown', () => {
  // The refusal is inside the single body, so both callers get it: an unreadable or lost list stops the delete
  // before any other condition is consulted.
  const definition = source.indexOf('async function clearBlobHex(')
  const head = source.slice(definition, definition + 400)
  assert.ok(head.includes('kept.isLost()'), 'the shared body refuses while the ledger is unknown')
  assert.ok(
    head.indexOf('kept.isLost()') < head.indexOf('isOwnedBlob(hex)'),
    'the unknown-ledger refusal is the first condition, not a later one'
  )
})
