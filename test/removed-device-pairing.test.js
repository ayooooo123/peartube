// A device that was removed from the account still holds its secret. Its app must not hand that
// secret to a new device, by a code or by a TV's QR. Real nodes on a local DHT.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { generateRecoveryPhrase } from '../src/mnemonic.js'

const REMOVED = 'This device was removed from the account. It cannot link other devices.'
const removed = (err) => err.message === REMOVED && err.code === 'device_removed'
const opts = { timeout: 180_000 }

async function until(fn, label, ms = 45_000, timedOut = (message) => new Error(message)) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw timedOut(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

// `until` for the behavior under test: a miss is a failed assertion, not a broken setup.
const holds = (fn, label) =>
  until(fn, label, 15_000, (message) => new assert.AssertionError({ message }))

// A is the creator, B is linked with the words.
async function account(t) {
  const testnet = await createTestnet(3)
  const base = mkdtempSync(join(tmpdir(), 'peartube-removed-pair-'))
  const nodes = {}
  t.after(async () => {
    await Promise.all(Object.values(nodes).map((node) => node.close().catch(() => {})))
    await testnet.destroy()
    rmSync(base, { recursive: true, force: true })
  })
  const { mnemonic, channelKey } = generateRecoveryPhrase(12)
  const own = { tracker: channelKey }
  const w = {
    nodes,
    own,
    open: async (name, options = own) => {
      nodes[name] = await createNode({
        storage: join(base, name),
        bootstrap: testnet.bootstrap,
        ...options
      })
      return nodes[name]
    },
    close: async (name) => {
      await nodes[name].close()
      delete nodes[name]
    },
    // '' for a new device that never got the secret.
    secret: (name) => {
      const file = join(base, name, 'identity.json')
      return existsSync(file) ? JSON.parse(readFileSync(file)).masterSeed || '' : ''
    },
    lists: async (name, key) =>
      (await nodes[name].identity()).writers.some((writer) => writer.key === key)
  }
  await w.open('A', { ...own, found: true, mnemonic })
  await w.open('B', { ...own, mnemonic })
  await nodes.B.claimWithMnemonic(mnemonic, { alias: 'B' })
  w.b = nodes.B.status().writer
  await until(() => w.lists('A', w.b), 'A to list B')
  await until(() => nodes.B.channel.writable, 'B to become a writer')
  w.remove = async () => {
    assert.equal((await nodes.A.revokeWriter(w.b)).revoked, true)
    await until(async () => !(await w.lists('A', w.b)), 'A to drop B')
  }
  w.learns = () =>
    until(async () => (await nodes.B.identity()).role === null, 'B to learn of its removal')
  return w
}

// The new device D asks with a code. `settled` never rejects: it holds the secret or the error.
async function askWithCode(w, uri, name = 'D', timeoutMs = 30_000) {
  const guest = await w.open(name, { guest: true })
  const settled = guest.pairJoin({ uri, deviceName: name, timeoutMs }).then(
    (res) => ({ secret: res.masterSeed }),
    (error) => ({ error })
  )
  return { settled }
}
const request = (node) => until(() => node.pairStatus().pendingRequest, 'the request')

// D links with the secret it got, and the creator accepts what D publishes.
async function becomesWriter(w, secret, name = 'D') {
  await w.close(name)
  const device = await w.open(name, { ...w.own, masterSeed: secret })
  await device.claimWithSeed(secret, { alias: name })
  await until(() => w.lists('A', device.status().writer), `A to list ${name}`)
  const id = `imdb:tt${name.charCodeAt(0)}00001`
  await device.publish({ id, title: name }, Readable.from([randomBytes(512)]))
  await until(async () => (await w.nodes.A.search(id)).length, `A to see a title of ${name}`)
}

test('a removed device makes no code and answers no TV, also after a restart', opts, async (t) => {
  const w = await account(t)
  await w.remove()
  await w.learns()
  const tv = await w.open('TV', { guest: true })
  const qr = tv.pairStart({ mode: 'candidate', deviceName: 'TV' }).qrPayload
  const refuses = async () => {
    await holds(() => {
      try {
        w.nodes.B.pairStart({ deviceName: 'B' })
        return false
      } catch (err) {
        return removed(err)
      }
    }, 'B to refuse a code')
    assert.equal(w.nodes.B.pairStatus().active, false)
    await assert.rejects(
      () => w.nodes.B.pairAccept({ uri: qr, phoneName: 'B', timeoutMs: 20_000 }),
      removed
    )
  }
  await refuses()
  await w.close('B')
  await w.open('B')
  await refuses()
  assert.equal(w.secret('TV'), '')
})

test('a code made before the removal closes when the device learns of it', opts, async (t) => {
  const w = await account(t)
  const { uri } = w.nodes.B.pairStart({ deviceName: 'B' })
  await w.remove()
  await w.learns()
  await holds(() => !w.nodes.B.pairStatus().active, 'the code to close')
  const { settled } = await askWithCode(w, uri, 'D', 5_000)
  assert.equal((await settled).secret, undefined)
  assert.equal(w.nodes.B.pairStatus().pendingRequest, undefined)
})

test(
  'a request that waits is refused when an offline device learns of its removal',
  opts,
  async (t) => {
    const w = await account(t)
    await w.close('B')
    await w.remove()
    await w.close('A')
    const b = await w.open('B')
    const { settled } = await askWithCode(w, b.pairStart({ deviceName: 'B' }).uri)
    const { requestId } = await request(b)
    await w.open('A')
    await w.learns()
    await holds(() => !b.pairStatus().active, 'the request to close')
    await assert.rejects(() => b.pairApprove(requestId), removed)
    const res = await settled
    assert.equal(res.secret, undefined)
    assert.match(res.error.message, /The other device was removed from the account/)
  }
)

test('a TV whose QR was scanned before the removal gets no secret', opts, async (t) => {
  const w = await account(t)
  const { b, nodes } = { b: w.nodes.B, nodes: w.nodes }
  await w.open('TV', { guest: true })
  const qr = nodes.TV.pairStart({ mode: 'candidate', deviceName: 'TV' }).qrPayload
  const { requestId } = await b.pairAccept({ uri: qr, phoneName: 'B', timeoutMs: 30_000 })
  await w.remove()
  await w.learns()
  await holds(() => !b.pairStatus().accepting, 'the TV session to close')
  await assert.rejects(() => b.pairApprove(requestId), removed)
  assert.equal(b.pairStatus().lastEvent.reason, REMOVED)
  assert.equal(w.secret('TV'), '')
})

// Open by design: nothing on this device can tell yet. The linked new device stays until removed.
test(
  'KNOWN LIMIT: a device that has not learned of its removal still links another',
  opts,
  async (t) => {
    const w = await account(t)
    await w.close('B')
    await w.remove()
    await w.close('A')
    const b = await w.open('B')
    const { settled } = await askWithCode(w, b.pairStart({ deviceName: 'B' }).uri)
    assert.equal((await b.pairApprove((await request(b)).requestId)).approved, true)
    const { secret } = await settled
    await w.open('A')
    await w.learns()
    await becomesWriter(w, secret)
  }
)

test(
  'a linked device and the creator link new devices, by code and by the TV way',
  opts,
  async (t) => {
    const w = await account(t)
    for (const [inviter, code, tv] of [
      ['B', 'D', 'E'],
      ['A', 'F', 'G']
    ]) {
      const node = w.nodes[inviter]
      const { settled } = await askWithCode(w, node.pairStart({ deviceName: inviter }).uri, code)
      assert.equal((await node.pairApprove((await request(node)).requestId)).approved, true)
      await becomesWriter(w, (await settled).secret, code)

      const screen = await w.open(tv, { guest: true })
      const uri = screen.pairStart({ mode: 'candidate', deviceName: tv }).qrPayload
      const { requestId } = await node.pairAccept({ uri, phoneName: inviter, timeoutMs: 30_000 })
      assert.equal((await node.pairApprove(requestId)).linked, true)
      await becomesWriter(w, w.secret(tv), tv)
    }
  }
)

test(
  'a device whose own grant has not arrived links another while the creator is offline',
  opts,
  async (t) => {
    const w = await account(t)
    const secret = w.secret('A')
    await w.close('A')
    await w.close('B')
    // Holds the secret and has met no other device yet, so it is not a writer.
    const c = await w.open('C', { ...w.own, masterSeed: secret })
    assert.equal(c.channel.writable, false)
    const { settled } = await askWithCode(w, c.pairStart({ deviceName: 'C' }).uri)
    assert.equal((await c.pairApprove((await request(c)).requestId)).approved, true)
    assert.equal((await settled).secret, secret)
  }
)

test(
  'a device that cannot read whether it was removed keeps the request and says try again',
  opts,
  async (t) => {
    const w = await account(t)
    const b = w.nodes.B
    const { settled } = await askWithCode(w, b.pairStart({ deviceName: 'B' }).uri)
    const { requestId } = await request(b)
    const { view } = b.channel
    Object.defineProperty(b.channel, 'writable', { configurable: true, get: () => false })
    const get = view.get
    view.get = async (key, options) => {
      if (String(key).startsWith('revoked/')) {
        throw Object.assign(new Error('timeout'), { code: 'REQUEST_TIMEOUT' })
      }
      return get.call(view, key, options)
    }
    await assert.rejects(() => b.pairApprove(requestId), /Try again/)
    assert.equal(b.pairStatus().pendingRequest.requestId, requestId)
    view.get = get
    delete b.channel.writable
    assert.equal((await b.pairApprove(requestId)).approved, true)
    assert.equal((await settled).secret, w.secret('A'))
  }
)

test('a removed device that was locked refuses after it is unlocked', opts, async (t) => {
  const w = await account(t)
  const b = w.nodes.B
  b.setupVault({ passphrase: 'made up passphrase', iterations: 10_000 })
  b.lockVault()
  await w.remove()
  await until(() => !b.channel.writable, 'B to lose its writer')
  assert.throws(() => b.pairStart({ deviceName: 'B' }), /Unlock your vault/)
  b.unlockVault({ passphrase: 'made up passphrase' })
  await holds(() => {
    try {
      b.pairStart({ deviceName: 'B' })
      return false
    } catch (err) {
      return removed(err)
    }
  }, 'B to refuse a code')
  assert.equal(b.pairStatus().active, false)
})
