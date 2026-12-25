// After a link or a restore an app sends its local copies before the account's own records have arrived. A copy must not
// replace what the account holds by then, unless the copy is newer. A followed channel has no known time: the app sends
// the date 1, and the copy only fills a gap.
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
const creator = (n, name, addedAt) => [
  `discover:youtube:UC${n}`,
  { source: 'youtube', id: `UC${n}`, name, addedAt }
]
const channel = (n, alias, addedAt) => {
  const key = `c${n}`.repeat(32)
  return [`source:${key}`, { key, kind: 'channel', alias, addedAt }]
}
const nameOf = (item) => item?.value?.name ?? item?.value?.alias

// What the account did, the copy that the other device sends, and the name both must show at the end.
const newer = [['put', 'Account', T + HOUR]]
const older = [['put', 'Account', T]]
const renamed = [
  ['put', 'Copy', T],
  ['put', 'Account', T]
]
const unfollowed = [['put', 'Copy', T], ['del']]
const CASES = [
  ['creator, a newer entry', creator, newer, T, 'Account'],
  ['creator, an unfollow', creator, unfollowed, T, undefined],
  ['creator, an older entry', creator, older, T + HOUR, 'Copy'],
  ['creator, nothing', creator, [], T, 'Copy'],
  ['channel, an entry', channel, newer, 1, 'Account'],
  ['channel, a new name with the same follow time', channel, renamed, 1, 'Account'],
  ['channel, an unfollow', channel, unfollowed, 1, undefined],
  ['channel, nothing', channel, [], 1, 'Copy']
].map(([name, record, account, copyAt, want], n) => ({
  name,
  account,
  want,
  copyAt,
  key: record(n)[0],
  value: (title, at) => record(n, title, at)[1]
}))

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
    for (const { key, value, account } of CASES) {
      for (const [act, title, at] of account)
        await (act === 'del' ? a.accountDelete(key) : a.accountPut(key, value(title, at)))
    }
    // No network: none of the account's records is here when the copies are sent.
    const offline = await start(dirB, { mnemonic: PHRASE, join: true, bootstrap: [] })
    for (const { key, value, copyAt } of CASES) {
      const res = await offline.accountPut(key, value('Copy', copyAt)).catch((err) => err)
      assert.equal(Boolean(res.queued), !writer, String(res?.message || 'direct or waiting write'))
    }
    await stop(offline)

    const b = await start(dirB, { join: true })
    await link(a, b)
    await until(() => b.vaultStatus().pendingCount === 0, 'nothing waits')
    // The device has the account's last record, and the account has the copy that only this device had.
    await a.accountPut('watch:last', { id: 'last', positionMs: 1, updatedAt: T })
    await until(async () => Boolean(await b.accountGet('watch:last')), 'the records arrived')
    for (const { key } of CASES.filter(({ account }) => account.length === 0))
      await until(async () => Boolean(await a.accountGet(key)), 'the copy arrived')
    for (const { name, key, value, want, copyAt } of CASES) {
      await t.test(name, async () => {
        for (const node of [a, b]) assert.equal(nameOf(await node.accountGet(key)), want)
        if (copyAt !== 1) return
        const res = await b.accountPut(key, value('Copy', copyAt))
        assert.equal(res.skipped, true, 'a connected device does not write the copy either')
        assert.equal(nameOf(await b.accountGet(key)), want)
        if (want === 'Copy') assert.equal((await a.accountGet(key)).value.addedAt, 1)
      })
    }
  })
}
