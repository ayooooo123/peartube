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
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { getHeapSnapshot } from 'node:v8'
import b4a from 'b4a'
import { createExternalStore } from '../src/external/store.js'
import { createIdentity } from '../src/node/identity.js'
import { mnemonicToMasterSeed } from '../src/mnemonic.js'
import { createNode } from '../src/index.js'
import { rebuildView } from '../src/rebuild-view.js'
import { decryptVaultPayload } from '../src/vault.js'

// Shared with peartube-native, whose Rust engine opens the same cases (fixtures/storage-format-reference.json).
const TABLE = new URL('./fixtures/storage-format.json', import.meta.url)
const HARNESS = new URL('./worklet-harness.js', import.meta.url)
const table = existsSync(TABLE)
  ? JSON.parse(readFileSync(TABLE, 'utf8'))
  : { storageFormat: 1, cases: [], preOpen: [], legacy: { rows: [] }, providers: [] }
const HEX64 = /^[0-9a-f]{64}$/

// A checkout without the table runs none of its cases: that fails here, not as a smaller passing suite.
test('the shared storage-format table and the production-worklet harness are present', () => {
  assert.ok(existsSync(TABLE), 'test/fixtures/storage-format.json holds the folder cases')
  assert.ok(existsSync(HARNESS), 'test/worklet-harness.js runs the production worklet')
  assert.ok(table.cases.length > 0 && table.preOpen.length > 0 && table.legacy.rows.length > 0)
  assert.ok(table.providers.length > 0)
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

// Every string the heap still holds; taking the snapshot collects garbage first.
async function heapStrings() {
  const stream = getHeapSnapshot()
  stream.setEncoding('utf8')
  let text = ''
  for await (const chunk of stream) text += chunk
  return new Set(JSON.parse(text).strings)
}

// `enrollKey`: enrolls the vault under that raw key and locks it, then no seed or access key that identity.json held
// may stay in memory. identity.json is removed and the vault unlocked, so the next save writes the fields this engine
// does not read from what it kept, not from the file.
async function enrollAndLock(id, dir, c) {
  id.setupVault({ rawKeyHex: c.enrollKey })
  id.lockVault()
  const held = await heapStrings()
  const saved = JSON.parse(c.files['identity.json'])
  const secrets = [saved.masterSeed, ...Object.values(saved.accessKeys)]
  assert.deepEqual(
    secrets.filter((s) => held.has(s)),
    [],
    'a locked vault leaves no seed or access key that identity.json held in memory'
  )
  rmSync(join(dir, 'identity.json'))
  id.unlockVault({ rawKeyHex: c.enrollKey })
}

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
      const { channelKey } = id.ensureVaultPersisted()
      if (c.accessKey) await id.addAccessKey(c.accessKey)
      if (c.enrollKey) await enrollAndLock(id, dir, c)
      id.saveIdentity()
      const { recovery, ...saved } = readJson(dir, 'identity.json')
      if (expect.recoveryWords) {
        // A seal differs on each write, so the words are compared, opened by a second engine from the file.
        const reopened = createIdentity({ storage: dir, vaultKey: c.vaultKey || null })
        assert.equal(reopened.vaultIdentityFields().wordsBackup, 'needed')
        const words = reopened.recoveryWords().mnemonic
        assert.equal(recovery.channelKey, channelKey)
        if (expect.recoveryWords === 'minted') {
          assert.equal(b4a.toString(mnemonicToMasterSeed(words), 'hex'), saved.masterSeed)
        } else assert.equal(words, expect.recoveryWords)
      } else assert.deepEqual(recovery, expect.recovery)
      if (expect.channelKey === 'minted') {
        assert.match(channelKey, HEX64)
        assert.match(saved.masterSeed, HEX64)
        assert.deepEqual(saved, { ...expect.identity, masterSeed: saved.masterSeed })
      } else {
        assert.equal(channelKey, expect.channelKey)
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

for (const [marker, code] of [
  ['{"format":2}', 'STORAGE_FORMAT_TOO_NEW'],
  ['{', 'STORAGE_FORMAT_UNREADABLE']
]) {
  for (const [mode, options] of [
    ['check', { check: true }],
    ['rebuild', {}],
    ['rollback', { rollback: true }]
  ]) {
    test(`offline ${mode} leaves the whole store untouched on ${code}`, async (t) => {
      const storage = folder(t, {})
      const node = await createNode({ storage, bootstrap: [], worklet: true, streamServer: false })
      await node.close()
      writeFileSync(join(storage, 'storage-format.json'), marker)
      const before = snapshot(storage)
      const error = await rebuildView({ storage, ...options }).catch((err) => err)
      assert.equal(error.code, code)
      assert.deepEqual(snapshot(storage), before)
    })
  }
}

for (const row of table.providers) {
  test(`provider recovery into cast: ${row.name}`, (t) => {
    const root = folder(t, {
      'node/external-providers.json': JSON.stringify({
        debrid: [{ id: 'one', type: 'torbox', apiKey: 'fixture' }]
      })
    })
    const cast = join(root, 'cast')
    mkdirSync(cast)
    for (const [file, text] of Object.entries(row.files)) writeFileSync(join(cast, file), text)
    const before = snapshot(cast)
    createExternalStore(cast, { legacyStorageDirs: [join(root, 'node')] })
    if (row.allowed) {
      const saved = JSON.parse(readFileSync(join(cast, 'external-providers.json'), 'utf8'))
      assert.equal(saved.debrid[0].id, 'one')
    } else {
      assert.deepEqual(
        snapshot(cast),
        before,
        'provider recovery must not change a refused cast folder'
      )
    }
  })
}

// Android passes every old store folder to reclaimLegacyStorage, node/ or not; each folder's own marker decides.
for (const row of table.legacy.rows) {
  test(`legacy folder reclaim: ${row.name}`, async (t) => {
    const root = folder(t, {})
    const legacyDir = join(root, 'trackers', 'old')
    mkdirSync(join(legacyDir, 'corestore'), { recursive: true })
    for (const [name, text] of Object.entries(row.files)) {
      writeFileSync(join(legacyDir, name), text, { mode: 0o600 })
    }
    const node = await createNode({
      storage: join(root, 'node'),
      masterSeed: table.legacy.account,
      bootstrap: [],
      worklet: true,
      streamServer: false
    })
    let before
    try {
      const to = node.status().channel
      if (row.migrated) {
        const marker = join(legacyDir, `.migrated-to-${to.slice(0, 16)}`)
        writeFileSync(marker, JSON.stringify({ ...table.legacy.migrationMarker, to }))
      }
      before = snapshot(legacyDir)
      await node.reclaimLegacyStorage({ legacyDirs: [legacyDir] })
    } finally {
      await node.close()
    }
    if (row.expect === 'removed') {
      assert.equal(existsSync(legacyDir), false, 'the reclaim deletes a folder this engine reads')
    } else {
      assert.deepEqual(
        snapshot(legacyDir),
        before,
        'a folder this engine cannot read keeps every byte and gains no file'
      )
    }
  })
}

async function productionWorklet(t) {
  const { spawnProductionWorklet } = await import(HARNESS.href)
  const worklet = await spawnProductionWorklet()
  t.after(() => worklet.close())
  return worklet
}

// Each way the app opens its folders, run as the app runs it: refused before any pre-open step writes.
const entries = {
  start: async (root, c, t) => {
    const worklet = await productionWorklet(t)
    if (c.useReceiverKey) await worklet.call('init', { castStorage: join(root, 'cast') })
    return worklet.call('start', {
      trackersDir: join(root, 'trackers'),
      defaultFolder: 'channels-v2',
      storageDir: join(root, 'node'),
      settings: { join: false, lan: false, bootstrap: [] },
      ...(c.useReceiverKey ? { useReceiverKey: true } : {})
    })
  },
  receiver: async (root, c, t) => {
    const worklet = await productionWorklet(t)
    await worklet.call('init', { castStorage: join(root, 'cast') })
    return worklet.call('receiverStart', {
      name: 'Storage format TV',
      settings: { join: false, lan: false, bootstrap: [] },
      ...(c.peerStorage ? { peerStorage: join(root, c.peerStorage) } : {})
    })
  },
  relay: (root) => openRelay(join(root, 'relay'))
}

// bin/relay.js under Bare, as a relay host runs it: it reports its fatal error and exits, or it is ready and stopped.
function openRelay(storage) {
  const relay = spawn(
    fileURLToPath(new URL('../node_modules/.bin/bare', import.meta.url)),
    [fileURLToPath(new URL('../bin/relay.js', import.meta.url))],
    {
      env: {
        PATH: process.env.PATH,
        HOME: storage,
        PEARTUBE_STORAGE: storage,
        PEARTUBE_API_HOST: '127.0.0.1',
        PEARTUBE_API_PORT: '0',
        PEARTUBE_BOOTSTRAP: '127.0.0.1:9',
        PEARTUBE_LAN: '0'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )
  const lines = []
  return new Promise((resolve, reject) => {
    for (const stream of [relay.stdout, relay.stderr]) {
      createInterface({ input: stream }).on('line', (line) => {
        lines.push(line)
        if (line.includes('relay ready')) relay.kill('SIGTERM')
      })
    }
    relay.once('exit', (code) => {
      const fatal = lines
        .map((line) => line.match(/"error":"(?:\w*Error: )?([^"\\]*)/))
        .find(Boolean)
      if (fatal) reject(new Error(fatal[1]))
      else if (lines.some((line) => line.includes('relay ready'))) resolve()
      else reject(new Error(`relay exited ${code}: ${lines.join('\n')}`))
    })
  })
}

for (const c of table.preOpen) {
  test(
    `storage format ${table.storageFormat} before open: ${c.name}`,
    { timeout: 60_000 },
    async (t) => {
      const root = folder(t, c.files)
      const before = c.expect.unchanged.map((rel) => snapshot(join(root, rel)))
      const refused = await entries[c.entry](root, c, t).then(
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
      for (const rel of c.expect.absent ?? [])
        assert.equal(existsSync(join(root, rel)), false, `no node opened under a new key: ${rel}`)
    }
  )
}
