// Repo-wide deletion-door ratchet.
//
// WHAT THIS FILE PROVES: every destructive core removal in src/ and bin/ is NAMED below, with what
// it removes and whether it settles the kept-copies ledger first. Adding, removing or editing one
// without updating this list fails the check, so the set cannot grow unnoticed.
//
// WHAT THIS FILE DOES NOT PROVE: that a NAMED site settles the ledger correctly. Entries marked
// UNGUARDED are a known-defect list, not a blessing. Runtime proof for each one belongs to the
// change that closes it.
//
// WHY A RATCHET AND NOT "one helper": the one-shared-read premise is false today. There is a
// guarded helper (clearBlobHex in src/node/blobs.js) and a set of other removal paths, and at least
// one of them reaches a purge with no ledger check at all.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCAN_DIRS = ['src', 'bin']

function jsFiles(dir) {
  return readdirSync(join(ROOT, dir), { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.js'))
    .map((f) => join(dir, f))
    .sort()
}

function sitesMatching(re) {
  const counts = new Map()
  for (const dir of SCAN_DIRS) {
    for (const rel of jsFiles(dir)) {
      for (const line of readFileSync(join(ROOT, rel), 'utf8').split('\n')) {
        const t = line.trim()
        if (!re.test(t)) continue
        const key = `${rel}::${t}`
        counts.set(key, (counts.get(key) || 0) + 1)
      }
    }
  }
  return counts
}

function asList(counts) {
  return [...counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
}

function diffSites(actual, entries) {
  const want = new Map(entries.map(([k, n]) => [k, n]))
  return {
    missing: asList(actual).filter(([k, n]) => want.get(k) !== n),
    gone: asList(want).filter(([k, n]) => actual.get(k) !== n)
  }
}

function format(rows) {
  return rows
    .map(([k, n]) => `  ['${k}', ${n}, '<what it removes, and whether it settles the ledger>'],`)
    .join('\n')
}

// [ "file::trimmed source line", occurrences, reason ]
const PURGE_SITES = [
  [
    'src/node/blobs.js::await victim.purge()',
    1,
    'The retry shared by the boot replay, an ordinary Clear Cache and a revoke, under withCoreHeld after dropOwned. UNGUARDED BY THE LEDGER: the only check before it is hasLiveBlobReference, which treats a list that failed to read as empty, so a saved core is purged. This is the live-loss door.'
  ],
  [
    'src/node/blobs.js::.purge({ discoveryKey: beaconDisc }, { force: true })',
    1,
    'The hive-relay beacon alias core for a blob purged immediately above. It removes the relay beacon record, not saved media, and only runs after that purge succeeded.'
  ],
  [
    'src/node/blobs.js::.then(() => core.purge())',
    1,
    "A half-written ingest core in put()'s catch, only when the source changed under us (err.restart) or the ingest was one-shot. It removes the core this call just created."
  ],
  [
    'src/node/blobs.js::await core.purge()',
    1,
    "dropStore(): a job's half-written core when the job is cancelled or dead-lettered, so an abandoned 60 GB cannot lie on disk. It removes the core that job wrote."
  ],
  [
    'src/node/blobs.js::.then(() => bad.purge())',
    1,
    'A copy written moments earlier in the same function whose sha256 or size did not match the source. It removes that copy, so a corrupt one is never served.'
  ],
  [
    'src/node/channel-landings.js::await ctx.storage.store.purge(key, { force: true })',
    1,
    'releaseLanding(): a channel landing core, released with force: true. It skips while another channel still holds the hex, but it consults NO kept-copies ledger.'
  ],
  [
    'src/node/migrate.js::.then(() => bad.purge())',
    1,
    'A just-written copy whose sha256 did not match the source during a migration. It removes the copy this function created.'
  ],
  [
    'src/node/replication-scopes.js::purge: (keys, opts) => storeSession.purge(keys, opts),',
    1,
    'A pass-through wrapper that exposes the underlying store purge on a scoped store. It decides nothing itself, so the ledger question belongs to its callers.'
  ]
]

// [ "file::trimmed source line", occurrences, reason ]
const KEEP_COPY_RELEASES = [
  [
    'src/acquire.js::return Promise.resolve(node.keepCopy(hex, false)).catch((err) => {',
    1,
    'Releases the hold on hex when an existing-copy job is discarded. It settles NO ledger and verifies NO current ownership, so a failed job can release protection for a copy another owner still holds.'
  ],
  [
    'src/node/channel.js::await Promise.resolve(ctx.blobs.keepCopy(prev.blobs, false)).catch((err) => {',
    1,
    "Releases the hold on the channel's PREVIOUS blob when a newer one is published. Scoped to that channel's own previous value, but it consults no ledger."
  ]
]

test('every core purge site is named in this file', () => {
  const actual = sitesMatching(/\.purge\(/)
  const { missing, gone } = diffSites(actual, PURGE_SITES)
  assert.deepEqual(
    [missing, gone],
    [[], []],
    [
      'The set of .purge( call sites in src/ and bin/ changed.',
      missing.length
        ? `\nNEW or CHANGED sites - each must be named with what it removes and whether it settles the ledger:\n${format(missing)}`
        : '',
      gone.length ? `\nSites that no longer match the allowlist:\n${format(gone)}` : '',
      '\nA removal path that consults no ledger is how a saved file gets deleted. Do not widen this list without stating the reason.'
    ].join('')
  )
})

test('every saved-copy hold release is named in this file', () => {
  const actual = sitesMatching(/keepCopy\(\s*[^,)]+,\s*false\s*\)/)
  const { missing, gone } = diffSites(actual, KEEP_COPY_RELEASES)
  assert.deepEqual(
    [missing, gone],
    [[], []],
    [
      'The set of keepCopy(..., false) call sites changed.',
      missing.length ? `\nNEW or CHANGED releases:\n${format(missing)}` : '',
      gone.length ? `\nReleases that no longer match the allowlist:\n${format(gone)}` : '',
      '\nEach release drops a saved-copy hold. It must verify that the caller still owns the copy before releasing it.'
    ].join('')
  )
})

test('every named door carries a reason', () => {
  for (const [key, , why] of [...PURGE_SITES, ...KEEP_COPY_RELEASES]) {
    assert.ok(
      typeof why === 'string' && why.trim().length >= 40,
      `${key} must carry a reason of at least 40 characters`
    )
  }
})

test('the guarded deletion helper still exists', () => {
  const blobs = readFileSync(join(ROOT, 'src/node/blobs.js'), 'utf8')
  assert.match(
    blobs,
    /function clearBlobHex\s*\(/,
    'src/node/blobs.js must still define clearBlobHex'
  )
  assert.match(blobs, /function keepCopy\s*\(/, 'src/node/blobs.js must still define keepCopy')
})
