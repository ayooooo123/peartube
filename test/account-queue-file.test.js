// The file of account writes that wait on this device: one row per entry, on disk before the app hears `queued`.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  appendFileSync,
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deriveIdentity, sealForPublicKey } from '../src/mnemonic.js'
import { createVaultPendingQueue } from '../src/vault-pending.js'

const A = deriveIdentity(
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
)
const B = deriveIdentity(
  'legal winner thank year wave sausage worth useful legal winner thank yellow'
)
const T0 = 1_700_000_000_000
const watch = (id, n) => ({
  type: 'put',
  key: `watch:${id}`,
  value: { key: id, id, positionMs: n, durationMs: 9_000_000, updatedAt: T0 + n }
})

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-queue-file-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const open = (dir, id = A) => createVaultPendingQueue(dir, () => id.sealPublicKey)
const positions = (rows) =>
  Object.fromEntries(rows.map(({ record }) => [record.key, record.value?.positionMs]))

test('500 writes to 10 entries leave 10 rows, each the newest', (t) => {
  const queue = open(folder(t))
  const started = performance.now()
  for (let n = 0; n < 500; n++) queue.sealPending(watch(`film-${n % 10}`, n), '', A.sealKeyPair)
  const ms = Math.round(performance.now() - started)
  t.diagnostic(`${statSync(queue.pendingFile).size} bytes, ${queue.pendingCount()} rows, ${ms} ms`)
  assert.equal(queue.pendingCount(), 10)
  const rows = queue.readSealedPending(A.sealKeyPair, { pruneUnreadable: true })
  assert.deepEqual(
    Object.values(positions(rows)).sort(),
    Array.from({ length: 10 }, (_, i) => 490 + i)
  )
})

test('a long list of an earlier build is reduced at the first read; unreadable rows cost no other row', (t) => {
  const queue = open(folder(t))
  const line = (record, id = A) =>
    sealForPublicKey(JSON.stringify({ ts: T0, record }), id.sealPublicKey)
  const lines = []
  for (let n = 0; n < 300; n++) lines.push(line(watch(`film-${n % 3}`, n)))
  const foreign = line(watch('film-0', 9_999), B)
  const unknown = line({ type: 'later-build', payload: 1 })
  lines.splice(100, 0, foreign, unknown, 'half a li')
  writeFileSync(queue.pendingFile, lines.join('\n') + '\n')

  const rows = queue.readSealedPending(A.sealKeyPair, { pruneUnreadable: true })
  assert.equal(queue.pendingCount(), 5, 'three entries, the row of B and the row of a later build')
  const text = readFileSync(queue.pendingFile, 'utf8')
  assert.ok(text.includes(foreign) && text.includes(unknown))
  const mine = positions(rows.filter(({ record }) => record.type === 'put'))
  assert.deepEqual(mine, { 'watch:film-0': 297, 'watch:film-1': 298, 'watch:film-2': 299 })
})

test('rows wait through 25 restarts, locked or not', (t) => {
  const dir = folder(t)
  open(dir).sealPending({ type: 'del', key: 'source:' + 'c'.repeat(64) })
  for (let n = 1; n <= 25; n++) {
    const queue = open(dir)
    // An even start stays locked: it has no key to read the rows.
    queue.sealPending(watch('film', n), '', n % 2 ? A.sealKeyPair : null)
    if (n % 2) queue.readSealedPending(A.sealKeyPair, { pruneUnreadable: true })
  }
  const queue = open(dir)
  const rows = queue.readSealedPending(A.sealKeyPair, { pruneUnreadable: true })
  assert.equal(queue.pendingCount(), 2)
  assert.deepEqual(
    rows.map(({ record }) => record.type),
    ['del', 'put']
  )
  assert.equal(rows[1].record.value.positionMs, 25)
})

test('a part of a line from a killed append does not spoil the next row', (t) => {
  const queue = open(folder(t))
  queue.sealPending(watch('one', 1), '', A.sealKeyPair)
  appendFileSync(queue.pendingFile, 'abcdef')
  const next = open(join(queue.pendingFile, '..'))
  next.sealPending(watch('two', 2))
  const rows = next.readSealedPending(A.sealKeyPair, { pruneUnreadable: true })
  assert.deepEqual(positions(rows), { 'watch:one': 1, 'watch:two': 2 })
})

test('a row that cannot be written is an error, and the rows before it stay', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-queue-file-'))
  t.after(() => {
    chmodSync(dir, 0o700)
    rmSync(dir, { recursive: true, force: true })
  })
  const queue = open(dir)
  queue.sealPending(watch('one', 1), '', A.sealKeyPair)
  const before = readFileSync(queue.pendingFile, 'utf8')
  chmodSync(queue.pendingFile, 0o400)
  chmodSync(dir, 0o500)
  assert.throws(() => queue.sealPending(watch('one', 2), '', A.sealKeyPair))
  assert.throws(() => queue.sealPending(watch('two', 2), '', A.sealKeyPair))
  assert.throws(
    () => queue.sealPending({ type: 'put', key: 'art:big', value: 'x'.repeat(70_000) }),
    /64 KiB/
  )
  assert.equal(readFileSync(queue.pendingFile, 'utf8'), before)
})

test('a kill while rows are replaced loses no row that was confirmed', async (t) => {
  const dir = folder(t)
  const script = `
    import { deriveIdentity } from ${JSON.stringify(new URL('../src/mnemonic.js', import.meta.url).href)}
    import { createVaultPendingQueue } from ${JSON.stringify(new URL('../src/vault-pending.js', import.meta.url).href)}
    import { writeSync } from 'node:fs'
    const id = deriveIdentity(${JSON.stringify(A.mnemonic || 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about')})
    const queue = createVaultPendingQueue(${JSON.stringify(dir)}, () => id.sealPublicKey)
    for (let n = 1; ; n++) {
      const film = 'film-' + (n % 4)
      queue.sealPending({ type: 'put', key: 'watch:' + film, value: { key: film, id: film,
        positionMs: n, durationMs: 9000000, updatedAt: ${T0} + n } }, '', id.sealKeyPair)
      writeSync(1, n + '\\n')
    }`
  for (let round = 0; round < 5; round++) {
    rmSync(join(dir, 'sealed-pending.ndjson'), { force: true })
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'inherit']
    })
    let out = ''
    child.stdout.on('data', (chunk) => {
      out += chunk
      if (out.split('\n').length > 40 + round * 7) child.kill('SIGKILL')
    })
    await once(child, 'close')
    const confirmed = Number(out.trim().split('\n').at(-1))
    const queue = open(dir)
    const got = positions(queue.readSealedPending(A.sealKeyPair, { pruneUnreadable: true }))
    assert.equal(queue.pendingCount(), 4)
    for (let n = confirmed - 3; n <= confirmed; n++)
      assert.ok(got[`watch:film-${n % 4}`] >= n, `round ${round}: write ${n} is there`)
  }
})
