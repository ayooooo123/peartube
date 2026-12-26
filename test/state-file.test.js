import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

async function loadStateFileModule() {
  try {
    return await import('../src/state-file.js')
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') return null
    throw err
  }
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-state-file-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('G3 JS state-file loader: missing file returns onMissing without writing', async () => {
  const mod = await loadStateFileModule()
  assert.ok(mod, 'src/state-file.js must exist')
  const { readJsonState } = mod

  withTempDir((dir) => {
    const file = join(dir, 'settings.json')
    const missing = readJsonState(file, { onMissing: () => ({ version: 1 }) })
    assert.deepEqual(missing, { version: 1 })
    assert.equal(existsSync(file), false)
  })
})

test('G3 JS state-file loader: writeJsonState and readJsonState round-trip atomically', async () => {
  const mod = await loadStateFileModule()
  assert.ok(mod, 'src/state-file.js must exist')
  const { readJsonState, writeJsonState } = mod

  withTempDir((dir) => {
    const file = join(dir, 'nested', 'state.json')
    const expected = { identity: 'abc', count: 3, list: ['x', 'y'] }
    writeJsonState(file, expected, { mode: 0o600 })
    const loaded = readJsonState(file)
    assert.deepEqual(loaded, expected)
  })
})

test('G3 JS state-file loader: corrupt JSON fails loudly, quarantines bytes, and blocks blind save', async () => {
  const mod = await loadStateFileModule()
  assert.ok(mod, 'src/state-file.js must exist')
  const { StateFileError, clearStateFileBlock, readJsonState, writeJsonState } = mod

  withTempDir((dir) => {
    const file = join(dir, 'identity.json')
    const badBytes = '{"seed": "truncated'
    writeFileSync(file, badBytes, 'utf8')

    let caught = null
    assert.throws(
      () => readJsonState(file, { now: () => 1700000000000 }),
      (err) => {
        caught = err
        return err instanceof StateFileError && err.code === 'STATE_FILE_CORRUPT'
      }
    )

    assert.equal(existsSync(file), false, 'corrupt original path must be moved aside')
    assert.ok(caught.quarantinePath, 'error must report quarantinePath')
    assert.equal(caught.quarantinePath, `${file}.corrupt-1700000000000`)
    assert.equal(readFileSync(caught.quarantinePath, 'utf8'), badBytes)

    // Blind write immediately after corrupt load must be refused until explicit recovery.
    assert.throws(
      () => writeJsonState(file, { reset: true }),
      (err) => err instanceof StateFileError && err.code === 'STATE_FILE_BLOCKED'
    )
    assert.equal(existsSync(file), false, 'blocked write must not recreate state file')

    // A second corruption in the same millisecond must not overwrite the first quarantine copy.
    writeFileSync(file, 'second-corrupt', 'utf8')
    let second = null
    assert.throws(
      () => readJsonState(file, { now: () => 1700000000000 }),
      (err) => {
        second = err
        return err instanceof StateFileError && err.code === 'STATE_FILE_CORRUPT'
      }
    )
    assert.equal(second.quarantinePath, `${file}.corrupt-1700000000000-1`)
    assert.equal(readFileSync(caught.quarantinePath, 'utf8'), badBytes)
    assert.equal(readFileSync(second.quarantinePath, 'utf8'), 'second-corrupt')

    // Explicit recovery clears the block and allows writing again.
    clearStateFileBlock(file)
    writeJsonState(file, { recovered: true })
    assert.deepEqual(readJsonState(file), { recovered: true })
  })
})

test('G3 JS state-file loader: malformed UTF-8 fails loudly and preserves raw quarantined bytes', async () => {
  const mod = await loadStateFileModule()
  assert.ok(mod, 'src/state-file.js must exist')
  const { StateFileError, readJsonState } = mod

  withTempDir((dir) => {
    const cases = [
      ['invalid-ff.json', Buffer.from([0x22, 0xff, 0x22])],
      ['overlong.json', Buffer.from([0x22, 0xc0, 0xaf, 0x22])],
      ['surrogate.json', Buffer.from([0x22, 0xed, 0xa0, 0x80, 0x22])],
      ['truncated-3byte.json', Buffer.from([0x22, 0xe2, 0x82])]
    ]

    for (const [name, badBuf] of cases) {
      const file = join(dir, name)
      writeFileSync(file, badBuf)

      let caught = null
      assert.throws(
        () => readJsonState(file, { now: () => 1700000000010 }),
        (err) => {
          caught = err
          return err instanceof StateFileError && err.code === 'STATE_FILE_CORRUPT'
        },
        `${name} must throw STATE_FILE_CORRUPT`
      )
      assert.equal(existsSync(file), false, `${name} must be moved aside`)
      assert.ok(caught.quarantinePath, `${name} must report quarantinePath`)
      const quarantined = readFileSync(caught.quarantinePath)
      assert.equal(
        Buffer.compare(quarantined, badBuf),
        0,
        `${name} quarantined bytes must match original bytes exactly`
      )
    }
  })
})

test('G3 JS state-file loader: failed validation quarantines file and fails loudly', async () => {
  const mod = await loadStateFileModule()
  assert.ok(mod, 'src/state-file.js must exist')
  const { StateFileError, readJsonState } = mod

  withTempDir((dir) => {
    const file = join(dir, 'store.json')
    writeFileSync(file, '{"version": "wrong"}', 'utf8')

    let caught = null
    assert.throws(
      () =>
        readJsonState(file, {
          validate: (val) => typeof val?.version === 'number',
          now: () => 1700000000001
        }),
      (err) => {
        caught = err
        return err instanceof StateFileError && err.code === 'STATE_FILE_CORRUPT'
      }
    )
    assert.ok(caught.quarantinePath && existsSync(caught.quarantinePath))
    assert.equal(existsSync(file), false)
  })
})

test('G3 JS state-file loader: unreadable path fails loudly and blocks overwrite', async () => {
  const mod = await loadStateFileModule()
  assert.ok(mod, 'src/state-file.js must exist')
  const { StateFileError, clearStateFileBlock, readJsonState, writeJsonState } = mod

  withTempDir((dir) => {
    const asDir = join(dir, 'settings.json')
    mkdirSync(asDir)

    assert.throws(
      () => readJsonState(asDir),
      (err) => err instanceof StateFileError && err.code === 'STATE_FILE_UNREADABLE'
    )
    assert.throws(
      () => writeJsonState(asDir, { overwritten: true }),
      (err) => err instanceof StateFileError && err.code === 'STATE_FILE_BLOCKED'
    )
    assert.equal(existsSync(asDir), true, 'unreadable path must remain untouched')

    if (
      process.platform !== 'win32' &&
      typeof process.getuid === 'function' &&
      process.getuid() !== 0
    ) {
      const noRead = join(dir, 'locked.json')
      const original = '{"secret":42}'
      writeFileSync(noRead, original, 'utf8')
      chmodSync(noRead, 0o000)
      try {
        assert.throws(
          () => readJsonState(noRead),
          (err) => err instanceof StateFileError && err.code === 'STATE_FILE_UNREADABLE'
        )
        // Blocked by failed load in same process.
        assert.throws(
          () => writeJsonState(noRead, { overwritten: true }),
          (err) => err instanceof StateFileError && err.code === 'STATE_FILE_BLOCKED'
        )
        // Even if block is cleared (simulating a fresh process), target readability probe blocks overwrite.
        clearStateFileBlock(noRead)
        assert.throws(
          () => writeJsonState(noRead, { overwritten: true }),
          (err) => err instanceof StateFileError && err.code === 'STATE_FILE_UNREADABLE'
        )
      } finally {
        chmodSync(noRead, 0o600)
      }
      assert.equal(
        readFileSync(noRead, 'utf8'),
        original,
        'original unreadable file bytes must remain intact after refused writes'
      )
    }
  })
})

test('G3 JS state-file loader: Bare runtime smoke test (import, round-trip, UTF-8 quarantine, write guard)', async () => {
  const mod = await loadStateFileModule()
  assert.ok(mod, 'src/state-file.js must exist')

  const repoRoot = resolve(import.meta.dirname, '..')
  const bareBin = join(repoRoot, 'node_modules', '.bin', 'bare')
  assert.ok(existsSync(bareBin), `Expected Bare binary at ${bareBin} (run npm ci)`)

  withTempDir((dir) => {
    const script = `
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  StateFileError,
  clearStateFileBlock,
  readJsonState,
  writeJsonState
} from './src/state-file.js'

function expect(cond, msg) {
  if (!cond) throw new Error(msg)
}

const dir = ${JSON.stringify(dir)}
const file = join(dir, 'bare-state.json')
expect(readJsonState(file, { onMissing: () => null }) === null, 'missing must return null')
writeJsonState(file, { runtime: 'bare', count: 7 }, { mode: 0o600 })
const loaded = readJsonState(file)
expect(loaded.runtime === 'bare' && loaded.count === 7, 'round-trip mismatch')

const badFile = join(dir, 'bare-bad-utf8.json')
const badBuf = Buffer.from([0x22, 0xff, 0x22])
writeFileSync(badFile, badBuf)
let caught = null
try {
  readJsonState(badFile, { now: () => 1700000000123 })
} catch (err) {
  caught = err
}
expect(caught instanceof StateFileError && caught.code === 'STATE_FILE_CORRUPT', 'invalid UTF-8 must fail corrupt')
expect(existsSync(badFile) === false, 'corrupt file must be quarantined')
expect(Buffer.compare(readFileSync(caught.quarantinePath), badBuf) === 0, 'quarantined bytes must match')

let blocked = null
try {
  writeJsonState(badFile, { shouldFail: true })
} catch (err) {
  blocked = err
}
expect(blocked instanceof StateFileError && blocked.code === 'STATE_FILE_BLOCKED', 'write after corrupt must block')
clearStateFileBlock(badFile)
console.log('BARE_STATE_FILE_SMOKE_OK')
`
    const res = spawnSync(bareBin, ['-e', script], {
      cwd: repoRoot,
      encoding: 'utf8'
    })
    assert.equal(
      res.status,
      0,
      `Bare smoke test failed (status=${res.status}):\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`
    )
    assert.match(res.stdout, /BARE_STATE_FILE_SMOKE_OK/)
  })
})
