// One device has its clock a day ahead and writes an entry. An edit that a person then makes on another device counts,
// also when it has to wait. An old copy that is sent later does not.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const VAULT_KEY = '7b'.repeat(32)
const RAW_KEY = 'cd'.repeat(32)
const DAY = 24 * 3_600_000
const LIMIT = { timeout: 240_000 }
const CHANNEL = 'ab'.repeat(32)
const HEX = { one: '11'.repeat(32), two: '22'.repeat(32) }

// Each kind of key: the value that carries `mark`, and how to read the mark back.
const KEYS = {
  'watch:film': [
    (mark, at) => ({ id: 'film', positionMs: mark === 'one' ? 1_000 : 2_000, updatedAt: at }),
    (value) => (value.positionMs === 1_000 ? 'one' : 'two')
  ],
  'shelf:peer': [(label, at) => ({ peer: 'peer', label, visitedAt: at }), (value) => value.label],
  [`source:${CHANNEL}`]: [
    (alias, at) => ({ key: CHANNEL, kind: 'channel', alias, addedAt: at }),
    (value) => value.alias
  ],
  'art:album:deadbeef': [
    (mark, at) => ({ url: `https://img.example/${mark}.jpg`, updatedAt: at }),
    (value) => (value.url.includes('one') ? 'one' : 'two')
  ],
  [`access:${CHANNEL}:1`]: [
    (mark, at) => ({ channel: CHANNEL, epoch: 1, key: HEX[mark], updatedAt: at }),
    (value) => (value.key === HEX.one ? 'one' : 'two')
  ],
  'external:config': [
    (mark, at) => ({ tmdbApiKey: mark, updatedAt: at }),
    (value) => value.tmdbApiKey
  ],
  'music:state': [
    (mark, at) => ({ trackKey: mark, queueKeys: [mark], index: 0, updatedAt: at }),
    (value) => value.trackKey
  ],
  'discover:youtube:UC832': [
    (name, at) => ({ source: 'youtube', id: 'UC832', name, addedAt: at }),
    (value) => value.name
  ]
}

async function until(fn, label) {
  const end = performance.now() + 45_000
  while (!(await fn())) {
    if (performance.now() > end) assert.fail(`timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

async function setup(t) {
  const testnet = await createTestnet(3)
  const nodes = new Set()
  const dirs = {
    a: mkdtempSync(join(tmpdir(), 'pt-ahead-')),
    b: mkdtempSync(join(tmpdir(), 'pt-ahead-'))
  }
  t.after(async () => {
    await Promise.allSettled([...nodes].map((node) => node.close()))
    await testnet.destroy()
    for (const dir of Object.values(dirs)) rmSync(dir, { recursive: true, force: true })
  })
  return {
    queueFile: join(dirs.b, 'sealed-pending.ndjson'),
    start: async (name, opts = {}) => {
      const node = await createNode({
        bootstrap: testnet.bootstrap,
        storage: dirs[name],
        join: name === 'b',
        ...opts
      })
      nodes.add(node)
      return node
    },
    stop: async (node) => {
      nodes.delete(node)
      await node.close()
    }
  }
}

const marks = async (node) => {
  const { raw } = await node.accountState()
  return Object.fromEntries(
    Object.entries(KEYS).map(([key, [, read]]) => [key, raw[key] ? read(raw[key].value) : ''])
  )
}
const all = (mark) => Object.fromEntries(Object.keys(KEYS).map((key) => [key, mark]))
const holds = async (node, mark) => Object.values(await marks(node)).every((got) => got === mark)
const revisions = async (node) => {
  const { raw } = await node.accountState()
  return Object.fromEntries(Object.keys(KEYS).map((key) => [key, raw[key].rev]))
}
const writeAll = async (node, mark, at) => {
  for (const [key, [value]] of Object.entries(KEYS)) await node.accountPut(key, value(mark, at))
}
const sent = (node) => until(() => node.vaultStatus().pendingCount === 0, 'nothing waits any more')
const linked = async (a, b) => {
  await b.connectPeer(a.peerKey)
  await until(async () => (await b.accountSyncStatus()).authenticatedPeers > 0, 'signed in')
}

test('edits after a clock that is a day ahead, on a device that may write', LIMIT, async (t) => {
  const app = await setup(t)
  const a = await app.start('a', { mnemonic: PHRASE })
  let b = await app.start('b', { mnemonic: PHRASE })
  await linked(a, b)
  await b.accountPut('watch:first', { id: 'first', positionMs: 1, updatedAt: Date.now() })
  await until(async () => (await b.accountSyncStatus()).writable, 'b may write')
  b.setupVault({ vmkHex: VAULT_KEY, rawKeyHex: RAW_KEY })
  const lockedWrite = async (mark, at) => {
    b.lockVault()
    await writeAll(b, mark, at)
    assert.equal(b.vaultStatus().pendingCount, Object.keys(KEYS).length)
  }
  const unlock = async () => {
    b.unlockVault({ rawKeyHex: RAW_KEY })
    const opened = () =>
      b.accountState().then(
        () => true,
        () => false
      )
    await until(opened, 'the account is open')
  }

  await writeAll(a, 'one', Date.now() + DAY)
  await until(() => holds(b, 'one'), 'the entries are synced')

  await t.test('a direct edit counts', async () => {
    await writeAll(b, 'two', Date.now())
    assert.deepEqual(await marks(b), all('two'))
    await until(() => holds(a, 'two'), 'the edits are synced')
  })

  await t.test('an edit made while the vault is locked counts, and is written once', async () => {
    await lockedWrite('one', Date.now())
    const lines = readFileSync(app.queueFile)
    await unlock()
    await sent(b)
    assert.deepEqual(await marks(b), all('one'))
    await until(() => holds(a, 'one'), 'the edits are synced')
    const before = await revisions(b)
    // A stop after the write and before the queue was cleared leaves the rows in the file.
    await app.stop(b)
    writeFileSync(app.queueFile, lines)
    b = await app.start('b', { vaultKey: VAULT_KEY })
    await linked(a, b)
    await sent(b)
    assert.deepEqual(await revisions(b), before)
  })

  await t.test('an old copy sent while the vault is locked does not count', async () => {
    const before = await revisions(b)
    await lockedWrite('two', Date.now() - 60_000)
    await unlock()
    await sent(b)
    assert.deepEqual(await marks(b), all('one'))
    assert.deepEqual(await revisions(b), before)
  })
})

test('edits made before the device may write count once it may', LIMIT, async (t) => {
  const app = await setup(t)
  const a = await app.start('a', { mnemonic: PHRASE })
  await writeAll(a, 'one', Date.now() + DAY)
  let b = await app.start('b', { mnemonic: PHRASE, bootstrap: [] })
  await writeAll(b, 'two', Date.now()).catch((err) =>
    assert.fail(`edits must wait: ${err.message}`)
  )
  await app.stop(b)
  b = await app.start('b')
  await linked(a, b)
  await sent(b)
  assert.deepEqual(await marks(b), all('two'))
  await until(() => holds(a, 'two'), 'the edits are synced')
})
