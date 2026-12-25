// After a link or a restore an app sends its local copies with their original times, before the account's own records
// have arrived. A copy must not replace what the account holds by then, unless the copy is newer.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const HOUR = 3_600_000
const T = Date.now() - 10 * HOUR
const follow = (id, name, addedAt) => [
  `discover:youtube:${id}`,
  { source: 'youtube', id, name, addedAt }
]

// What the account did, the copy that the other device sends, and the name both must show at the end.
const CASES = {
  'a newer entry': { account: [['put', 'Account', T + HOUR]], copy: ['Copy', T], want: 'Account' },
  'a new name with the same follow time': {
    account: [
      ['put', 'Copy', T],
      ['put', 'Account', T]
    ],
    copy: ['Copy', T],
    want: 'Account'
  },
  'an unfollow': { account: [['put', 'Copy', T], ['del']], copy: ['Copy', T], want: undefined },
  'an older entry': { account: [['put', 'Account', T]], copy: ['Copy', T + HOUR], want: 'Copy' },
  nothing: { account: [], copy: ['Copy', T], want: 'Copy' }
}
const names = Object.keys(CASES)
const idOf = (name) => `UC${names.indexOf(name)}`

async function until(fn, label) {
  const end = performance.now() + 45_000
  while (!(await fn())) {
    if (performance.now() > end) assert.fail(`timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

for (const writer of [true, false]) {
  const kind = writer ? 'a device that may write' : 'a device whose writes wait'
  test(`copies sent before the records arrive, ${kind}`, { timeout: 180_000 }, async (t) => {
    const testnet = await createTestnet(3)
    const nodes = new Set()
    const dirs = []
    const folder = () => dirs[dirs.push(mkdtempSync(join(tmpdir(), 'pt-copy-'))) - 1]
    t.after(async () => {
      await Promise.allSettled([...nodes].map((node) => node.close()))
      await testnet.destroy()
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    })
    const start = async (storage, opts) => {
      const node = await createNode({ bootstrap: testnet.bootstrap, storage, ...opts })
      nodes.add(node)
      return node
    }
    const stop = async (node) => {
      nodes.delete(node)
      await node.close()
    }
    const link = async (a, b) => {
      await b.connectPeer(a.peerKey)
      await until(async () => (await b.accountSyncStatus()).authenticatedPeers > 0, 'signed in')
    }
    const [dirB, a] = [folder(), await start(folder(), { mnemonic: PHRASE })]
    if (writer) {
      const b = await start(dirB, { mnemonic: PHRASE, join: true })
      await link(a, b)
      await b.accountPut('watch:first', { id: 'first', positionMs: 1, updatedAt: T })
      const first = async () => Boolean(await a.accountGet('watch:first'))
      await until(first, 'the device may write')
      await stop(b)
    }
    for (const name of names) {
      for (const [act, title, at] of CASES[name].account) {
        const [key, value] = follow(idOf(name), title, at)
        await (act === 'del' ? a.accountDelete(key) : a.accountPut(key, value))
      }
    }
    // No network: none of the account's records is here when the copies are sent.
    const offline = await start(dirB, { mnemonic: PHRASE, join: true, bootstrap: [] })
    for (const name of names) {
      const [title, at] = CASES[name].copy
      const [key, value] = follow(idOf(name), title, at)
      const res = await offline.accountPut(key, value).catch((err) => err)
      assert.equal(Boolean(res.queued), !writer, String(res?.message || 'direct or waiting write'))
    }
    await stop(offline)

    const b = await start(dirB, { join: true })
    await link(a, b)
    await until(() => b.vaultStatus().pendingCount === 0, 'nothing waits')
    // The device has the account's last record, and the account has the copy that only this device had.
    await a.accountPut('watch:last', { id: 'last', positionMs: 1, updatedAt: T })
    await until(async () => Boolean(await b.accountGet('watch:last')), 'the records arrived')
    const only = follow(idOf('nothing'))[0]
    await until(async () => Boolean(await a.accountGet(only)), 'the copy arrived')
    for (const name of names) {
      await t.test(`the account holds ${name}`, async () => {
        for (const node of [a, b]) {
          const got = await node.accountGet(follow(idOf(name))[0])
          assert.equal(got?.value?.name, CASES[name].want)
        }
      })
    }
  })
}
