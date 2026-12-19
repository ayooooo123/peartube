import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import b4a from 'b4a'
import { createIdentity } from '../src/node/identity.js'
import { createNode } from '../src/index.js'
import { decryptVaultPayload } from '../src/vault.js'

// Shared with peartube-native, whose Rust engine opens the same cases (fixtures/storage-format-reference.json).
const TABLE = new URL('./fixtures/storage-format.json', import.meta.url)
const HARNESS = new URL('./worklet-harness.js', import.meta.url)
const table = existsSync(TABLE)
  ? JSON.parse(readFileSync(TABLE, 'utf8'))
  : { storageFormat: 1, cases: [], preOpen: [] }
const HEX64 = /^[0-9a-f]{64}$/

// A checkout without the table runs none of its cases: that fails here, not as a smaller passing suite.
test('the shared storage-format table and the production-worklet harness are present', () => {
  assert.ok(existsSync(TABLE), 'test/fixtures/storage-format.json holds the folder cases')
  assert.ok(existsSync(HARNESS), 'test/worklet-harness.js runs the production worklet')
  assert.ok(table.cases.length > 0 && table.preOpen.length > 0)
})

function folder(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-storage-format-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text, { mode: 0o600 })
  }
  return dir
}

// Every file and folder in the folder, by relative path: each file's bytes and each folder's mtime, which moves when
// an entry is created and removed again (a probe), so a refused folder shows that nothing wrote there at all.
function snapshot(dir, base = dir, out = {}) {
  if (!existsSync(dir)) return out
  out[`${dir.slice(base.length + 1)}/`] = statSync(dir).mtimeMs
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
  test(`storage format ${table.storageFormat}: ${c.name}`, async (t) => {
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
      if (c.accessKey) await id.addAccessKey(c.accessKey)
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
      if (expect.vaultPayload) {
        const envelope = readJson(dir, 'vault.enc')
        const key = b4a.from(c.vaultKey, 'hex')
        assert.deepEqual(
          decryptVaultPayload(envelope.nonce, envelope.ct, key),
          expect.vaultPayload,
          'the re-sealed payload keeps the fields this engine does not read'
        )
      }
    }
    assert.deepEqual(readJson(dir, table.markerFile), { format: expect.format })
  })
}

test('a node refuses a folder a newer engine wrote before it opens a store there', async (t) => {
  const dir = folder(t, { 'storage-format.json': '{\n  "format": 2\n}\n' })
  const before = snapshot(dir)
  const opened = await createNode({ storage: dir, bootstrap: [] }).catch((err) => err)
  if (!(opened instanceof Error)) {
    await opened.close()
    assert.fail('the node opened a folder a newer engine wrote')
  }
  assert.equal(opened.code, 'STORAGE_FORMAT_TOO_NEW')
  assert.deepEqual(snapshot(dir), before)
})

// Each way the app opens its folders, run through the production worklet: refused before any pre-open step writes.
const entries = {
  start: (worklet, root) =>
    worklet.call('start', {
      trackersDir: join(root, 'trackers'),
      defaultFolder: 'channels-v2',
      storageDir: join(root, 'node'),
      settings: { join: false, lan: false, bootstrap: [] }
    }),
  receiver: async (worklet, root, c) => {
    await worklet.call('init', { castStorage: join(root, 'cast') })
    return worklet.call('receiverStart', {
      name: 'Storage format TV',
      settings: { join: false, lan: false, bootstrap: [] },
      ...(c.peerStorage ? { peerStorage: join(root, c.peerStorage) } : {})
    })
  }
}

for (const c of table.preOpen) {
  test(
    `storage format ${table.storageFormat} before open: ${c.name}`,
    { timeout: 60_000 },
    async (t) => {
      const root = folder(t, c.files)
      const before = c.expect.unchanged.map((rel) => snapshot(join(root, rel)))
      const { spawnProductionWorklet } = await import(HARNESS.href)
      const worklet = await spawnProductionWorklet()
      t.after(() => worklet.close())
      const refused = await entries[c.entry](worklet, root, c).then(
        () => null,
        (err) => err
      )
      assert.ok(refused, `the ${c.entry} opened a folder it must refuse with ${c.expect.error}`)
      assert.ok(refused.message.startsWith(`${c.expect.error}: `), refused.message)
      assert.deepEqual(
        c.expect.unchanged.map((rel) => snapshot(join(root, rel))),
        before,
        'every refused folder keeps every byte and gains no file or folder'
      )
    }
  )
}
