import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createIdentity } from '../src/node/identity.js'
import { createNode } from '../src/index.js'

// Shared with peartube-native, whose Rust engine opens the same cases (fixtures/storage-format-reference.json).
const table = JSON.parse(
  readFileSync(new URL('./fixtures/storage-format.json', import.meta.url), 'utf8')
)
const HEX64 = /^[0-9a-f]{64}$/

function folder(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-storage-format-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(dir, name), text, { mode: 0o600 })
  return dir
}

// Every file in the folder, by relative path, with its bytes.
function snapshot(dir, base = dir, out = {}) {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) snapshot(path, base, out)
    else out[path.slice(base.length + 1)] = readFileSync(path).toString('base64')
  }
  return out
}

const readJson = (dir, name) =>
  existsSync(join(dir, name)) ? JSON.parse(readFileSync(join(dir, name), 'utf8')) : null

for (const c of table.cases) {
  test(`storage format ${table.storageFormat}: ${c.name}`, (t) => {
    const dir = folder(t, c.files)
    const before = snapshot(dir)
    const { expect } = c
    let id
    try {
      id = createIdentity({ storage: dir, vaultKey: c.vaultKey || null })
    } catch (err) {
      assert.equal(expect.result, 'refuse', `unexpected refusal: ${err.message}`)
      assert.equal(err.code, expect.error)
      assert.ok(err.message.startsWith(`${expect.error}: `), err.message)
      assert.deepEqual(snapshot(dir), before, 'a refused folder keeps every byte and gains no file')
      return
    }
    assert.notEqual(expect.result, 'refuse', `opened a folder it must refuse with ${expect.error}`)
    if (expect.result === 'locked') {
      assert.equal(id.isVaultLocked(), true)
      assert.equal(id.ensureVault(), null, 'a locked vault mints no seed')
      for (const name of Object.keys(c.files)) {
        assert.equal(snapshot(dir)[name], before[name], `${name} keeps its bytes`)
      }
    } else {
      const vault = id.ensureVaultPersisted()
      id.saveIdentity()
      const saved = readJson(dir, 'identity.json')
      if (expect.channelKey === 'minted') {
        assert.match(vault.channelKey, HEX64)
        assert.match(saved.masterSeed, HEX64)
        assert.deepEqual(saved, { ...expect.identity, masterSeed: saved.masterSeed })
      } else {
        assert.equal(vault.channelKey, expect.channelKey)
        assert.deepEqual(saved, expect.identity)
      }
    }
    assert.deepEqual(readJson(dir, table.markerFile), { format: expect.format })
  })
}

test('a node refuses a folder a newer engine wrote before it opens a store there', async (t) => {
  const marked = table.cases.find((c) => c.expect.error === 'STORAGE_FORMAT_TOO_NEW')
  const dir = folder(t, marked.files)
  const before = snapshot(dir)
  const opened = await createNode({ storage: dir, bootstrap: [] }).catch((err) => err)
  if (!(opened instanceof Error)) {
    await opened.close()
    assert.fail('the node opened a folder a newer engine wrote')
  }
  assert.equal(opened.code, 'STORAGE_FORMAT_TOO_NEW')
  assert.deepEqual(snapshot(dir), before)
})
