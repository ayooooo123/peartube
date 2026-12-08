import test from 'node:test'
import assert from 'node:assert/strict'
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
import { join } from 'node:path'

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

test('G3 JS state-file loader: corrupt JSON fails loudly and quarantines bad file aside', async () => {
  const mod = await loadStateFileModule()
  assert.ok(mod, 'src/state-file.js must exist')
  const { StateFileError, readJsonState } = mod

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

test('G3 JS state-file loader: unreadable path fails loudly without touching it', async () => {
  const mod = await loadStateFileModule()
  assert.ok(mod, 'src/state-file.js must exist')
  const { StateFileError, readJsonState } = mod

  withTempDir((dir) => {
    const asDir = join(dir, 'settings.json')
    mkdirSync(asDir)

    assert.throws(
      () => readJsonState(asDir),
      (err) => err instanceof StateFileError && err.code === 'STATE_FILE_UNREADABLE'
    )
    assert.equal(existsSync(asDir), true, 'unreadable path must remain untouched')

    if (
      process.platform !== 'win32' &&
      typeof process.getuid === 'function' &&
      process.getuid() !== 0
    ) {
      const noRead = join(dir, 'locked.json')
      writeFileSync(noRead, '{"ok":true}', 'utf8')
      chmodSync(noRead, 0o000)
      try {
        assert.throws(
          () => readJsonState(noRead),
          (err) => err instanceof StateFileError && err.code === 'STATE_FILE_UNREADABLE'
        )
        assert.equal(existsSync(noRead), true)
      } finally {
        chmodSync(noRead, 0o600)
      }
    }
  })
})
