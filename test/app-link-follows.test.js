// An app asks the person before the follows of a device go to an account that it links to. The engine must not send
// them by itself, not at the link, not at a later start. The device that created the account sends its own.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { openPeerApi } from '../src/peer-api.js'

const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const CREATORS = 'c1'.repeat(32)
const LOCAL = 'd2'.repeat(32)
const TAPPED = 'e3'.repeat(32)
const source = (key) => ({ key, kind: 'channel', alias: 'Channel' })

async function until(fn, label, ms = 45_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) assert.fail(`timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

async function setup(t) {
  const testnet = await createTestnet(3)
  const dirs = ['creator', 'linked'].map((name) =>
    mkdtempSync(join(tmpdir(), `pt-follows-${name}-`))
  )
  const open = new Set()
  t.after(async () => {
    await Promise.allSettled([...open].map((app) => app.close()))
    await testnet.destroy()
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })
  // The engine as an app runs it: a node with the peer API. Its HTTP server, which keeps the follows in step with the
  // account, opens when a provider stream plays or a cast starts.
  const start = async (storage, opts) => {
    const node = await createNode({
      storage,
      bootstrap: testnet.bootstrap,
      streamServer: false,
      ...opts
    })
    const api = await openPeerApi({ node, storage, listen: false, onSourcesChanged() {} })
    await api.ensureHttpBridge()
    const app = {
      node,
      async close() {
        open.delete(app)
        await api.close()
        await node.close()
      }
    }
    open.add(app)
    return app
  }
  return {
    creator: () => start(dirs[0], { mnemonic: PHRASE, found: true, sources: [source(CREATORS)] }),
    linked: (opts) => start(dirs[1], { sources: [source(LOCAL)], ...opts })
  }
}

const holds = async (node, key) =>
  (await node.accountState()).sources.some((entry) => entry.key === key)

// Both devices are connected, and everything that the linked device wrote before this call has arrived.
async function settle(creator, linked, mark) {
  await linked.connectPeer(creator.peerKey)
  await until(() => holds(linked, CREATORS), 'the linked device reads the account')
  const id = `imdb:tt${mark}`
  const row = { key: id, id, positionMs: 1_000, durationMs: 9_000, updatedAt: Date.now() }
  await linked.accountPut(`watch:${id}`, row).catch(() => {})
  await until(() => creator.accountGet(`watch:${id}`), 'a write of the linked device arrives')
}

const byWords = (app) => app.linked({ mnemonic: PHRASE, join: true })

async function byCode(app, creator) {
  const guest = await app.linked({})
  const started = creator.pairStart({ deviceName: 'Creator' })
  const joining = guest.node.pairJoin({
    uri: started.uri,
    deviceName: 'Linked',
    timeoutMs: 30_000
  })
  const request = await until(
    () => creator.pairStatus().pendingRequest,
    'the creator sees the request'
  )
  await creator.pairApprove(request.requestId)
  const { masterSeed } = await joining
  // The account changed inside the open engine. The app can say nothing before its next start.
  await settle(creator, guest.node, '0850001')
  assert.equal(await holds(creator, LOCAL), false, 'no follow is sent during the link')
  await guest.close()
  return app.linked({ masterSeed, join: true })
}

for (const [name, link] of [
  ['the 12 words', byWords],
  ['a code', byCode]
]) {
  test(
    `a link by ${name} sends no follows until the person says so`,
    { timeout: 240_000 },
    async (t) => {
      const app = await setup(t)
      const creator = (await app.creator()).node
      await until(() => holds(creator, CREATORS), 'the creating device sends its own follows')

      let linked = await link(app, creator)
      await settle(creator, linked.node, '0850002')
      assert.equal(await holds(creator, LOCAL), false, 'no follow is sent after the link')
      await linked.close()

      // The person said "Not now", or closed the app before an answer.
      linked = await app.linked()
      await settle(creator, linked.node, '0850003')
      assert.equal(await holds(creator, LOCAL), false, 'no follow is sent after a restart')
      assert.ok(
        linked.node.listSources().some((entry) => entry.key === LOCAL),
        'the follow stays on the device'
      )

      // A tap on Follow, and a "Yes": both are writes that the app makes.
      await linked.node.accountPut(`source:${TAPPED}`, { ...source(TAPPED), addedAt: Date.now() })
      await until(() => holds(creator, TAPPED), 'a new follow is synced')
      await linked.node.accountPut(`source:${LOCAL}`, { ...source(LOCAL), addedAt: 1 })
      await until(() => holds(creator, LOCAL), 'the follows are synced after a yes')
    }
  )
}
