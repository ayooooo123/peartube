// The device that made the channel cannot be removed: the node, the HTTP route and the worklet method refuse it
// before anything is written. Three real nodes on a private test network: the creator, a device linked with the
// words and a device linked with a code. Every other linked device can still be removed.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import Autobee from 'autobee'
import b4a from 'b4a'
import CoreStorage from 'hypercore-storage'
import Corestore from 'corestore'
import createTestnet from 'hyperdht/testnet.js'
import { createApi } from '../src/http.js'
import { createNode } from '../src/index.js'
import { deriveAccountSlotKey } from '../src/account-apply.js'
import { deriveIdentityFromSeed, generateMnemonic, mnemonicToMasterSeed } from '../src/mnemonic.js'
import { createNodeMethods } from '../worklet/node-methods.js'

const REFUSED = 'This device made the channel and cannot be removed yet.'
const WAIT_MS = 45_000

const dirs = []
const tmp = (label) => {
  const dir = mkdtempSync(join(tmpdir(), `peartube-creator-kept-${label}-`))
  dirs.push(dir)
  return dir
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

async function until(fn, label) {
  const end = Date.now() + WAIT_MS
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
}

const outcome = (call) =>
  call().then(
    () => 'removed',
    (err) => err.message
  )

function removeThroughWorklet(node, writer) {
  const methods = createNodeMethods({ current: async () => node, send() {}, update() {} })
  return outcome(() => methods.revokeWriter({ writer }))
}

async function removeThroughHttp(node, writer) {
  const srv = createApi({ node, apiToken: 'made-up-token' })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  try {
    const res = await fetch(
      `http://127.0.0.1:${srv.address().port}/v1/identity/writers/${writer}`,
      { method: 'DELETE', headers: { authorization: 'Bearer made-up-token' } }
    )
    const body = await res.json()
    return res.ok ? 'removed' : `${res.status} ${body.error}`
  } finally {
    await new Promise((resolve) => srv.close(resolve))
  }
}

const watch = (id) => ({
  key: id,
  id,
  positionMs: 1_000,
  durationMs: 600_000,
  updatedAt: Date.now()
})
const beforeKey = (name) => `watch:imdb:before-${name}`
const afterKey = (name) => `watch:imdb:after-${name}`

// Every operation in one writer's log of a closed node's account store, oldest first.
async function accountLog(storage, writer) {
  const store = new Corestore(new CoreStorage(join(storage, 'account-store')))
  try {
    const core = store.get({ key: b4a.from(writer, 'hex') })
    await core.ready()
    const ops = []
    for (let i = 0; i < core.length; i++) {
      const value = await Autobee.decodeValue(await core.get(i, { wait: false }))
      if (value) ops.push(JSON.parse(b4a.toString(value)))
    }
    return ops
  } finally {
    await store.close()
  }
}

test(
  'no linked device can remove the creator, and every other linked device can be removed',
  { timeout: 240_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    const { bootstrap } = testnet
    const words = generateMnemonic(12)
    const seed = b4a.toString(mnemonicToMasterSeed(words), 'hex')
    const open = new Set()
    const start = async (opts) => {
      const node = await createNode({ bootstrap, ...opts })
      open.add(node)
      return node
    }
    const stop = async (node) => {
      open.delete(node)
      await node.close()
    }
    t.after(async () => {
      for (const node of open) await node.close()
      await testnet.destroy()
    })

    const creator = await start({ storage: tmp('creator'), mnemonic: words })
    const creatorKey = creator.status().writer
    assert.equal(creatorKey, creator.status().channel, 'this device made the channel')

    const wordsDir = tmp('words')
    const byWords = await start({ storage: wordsDir, mnemonic: words, join: true })
    await byWords.connectPeer(creator.peerKey)
    await byWords.claimWithMnemonic(words, { alias: 'Phone' })

    // The app joins with the code as a fresh node, then reopens its storage on the account it received.
    const codeDir = tmp('code')
    const fresh = await start({ storage: codeDir })
    const { code } = creator.pairStart({ deviceName: 'Creator' })
    const joining = fresh.pairJoin({ code, deviceName: 'TV', timeoutMs: 30_000, applyNow: false })
    const { requestId } = await until(() => creator.pairStatus().pendingRequest, 'the pair request')
    await creator.pairApprove(requestId)
    const { masterSeed } = await joining
    await stop(fresh)
    const byCode = await start({ storage: codeDir, masterSeed, join: true })
    await byCode.connectPeer(creator.peerKey)
    await byCode.connectPeer(byWords.peerKey)
    await byCode.claimWithSeed(masterSeed, { alias: 'TV' })

    const linked = { words: byWords, code: byCode }
    const nodes = [creator, byWords, byCode]
    const keys = nodes.map((node) => node.status().writer)
    assert.equal(new Set(keys).size, 3, 'every device has its own writer')
    const lists = async (node, expected) => {
      const { writers } = await node.identity()
      return (
        writers.length === expected.length &&
        expected.every((k) => writers.some((w) => w.key === k))
      )
    }
    for (const node of nodes) {
      await until(() => node.channel.writable && lists(node, keys), 'every device lists all three')
    }

    // A name gives the creator a `device:` record, which a removal deletes.
    await byWords.renameWriter(creatorKey, 'Old Laptop')
    const record = await byWords.accountGet(`device:${creatorKey}`)
    assert.equal(record.value.name, 'Old Laptop')
    const accountWriters = {}
    for (const [name, node] of Object.entries(linked)) {
      await until(
        async () => (await node.accountGet(`device:${creatorKey}`))?.rev === record.rev,
        `the record of the creator on ${name}`
      )
      const own = await until(
        () => node.accountGet(`device:${node.status().writer}`),
        `the own record of ${name}`
      )
      accountWriters[name] = own.value.accountWriterKey
    }

    const results = {}
    const written = {}
    for (const [name, node] of Object.entries(linked)) {
      await node.accountPut(beforeKey(name), watch(`imdb:before-${name}`))
      const length = node.channel.local.length
      results[name] = {
        node: await outcome(() => node.revokeWriter(creatorKey)),
        http: await removeThroughHttp(node, creatorKey),
        worklet: await removeThroughWorklet(node, creatorKey)
      }
      written[name] = node.channel.local.length - length
      await node.accountPut(afterKey(name), watch(`imdb:after-${name}`))
    }
    const refusals = { node: REFUSED, http: `400 ${REFUSED}`, worklet: REFUSED }
    assert.deepEqual(results, { words: refusals, code: refusals })
    assert.deepEqual(written, { words: 0, code: 0 }, 'a refusal writes nothing in the channel')
    for (const node of Object.values(linked)) {
      assert.deepEqual(await node.accountGet(`device:${creatorKey}`), record, 'the record stays')
      assert.ok(await lists(node, keys), 'the creator is still listed')
    }

    // The creator reads both writes that came after the refusals, so it has applied what came before them too.
    for (const name of Object.keys(linked)) {
      await until(() => creator.accountGet(afterKey(name)), `the last account write of ${name}`)
    }
    const saved = await creator.accountPut('watch:imdb:creator', watch('imdb:creator'))
    assert.equal(saved.rev, 1, 'the creator still writes to the account')
    await creator.publish(
      { id: 'imdb:tt0841777', title: 'Made-up Film' },
      Readable.from([randomBytes(512)])
    )
    for (const node of Object.values(linked)) {
      await until(
        async () => (await node.search('imdb:tt0841777')).length === 1,
        'the title that the creator published'
      )
    }

    // Controls: no device removes itself, and both other removals work.
    for (const node of nodes) {
      await assert.rejects(
        () => node.revokeWriter(node.status().writer),
        /Cannot remove this device from itself/
      )
    }
    const [, wordsKey, codeKey] = keys
    assert.equal((await byWords.revokeWriter(codeKey)).revoked, true)
    for (const node of [creator, byWords]) {
      await until(() => lists(node, [creatorKey, wordsKey]), 'the code device to leave')
    }
    assert.equal(await removeThroughHttp(creator, wordsKey), 'removed')
    await until(() => lists(creator, [creatorKey]), 'the words device to leave')

    await stop(byWords)
    await stop(byCode)
    const vault = deriveIdentityFromSeed(seed)
    const slot = (key) => deriveAccountSlotKey(vault.accountEncryptionKey, key)
    for (const [name, dir] of [
      ['words', wordsDir],
      ['code', codeDir]
    ]) {
      const log = await accountLog(dir, accountWriters[name])
      const at = (key) => log.findIndex((op) => op.slotKey === slot(key))
      assert.ok(at(beforeKey(name)) > 0, 'the account log has the write before the refusals')
      assert.equal(
        at(afterKey(name)) - at(beforeKey(name)),
        1,
        'a refusal writes nothing in the account log'
      )
      assert.ok(
        !log.some((op) => op.type === 'revoke' && op.writer === vault.accountKey),
        'the account writer of the creator is never removed'
      )
    }
  }
)
