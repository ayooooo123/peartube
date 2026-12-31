// A download that fails waits a minute before it starts again. On a full disk it once started again at once, without
// an end, and the whole app stood still.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs, { mkdtempSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'

const BLOCKS = 3
const NAMES = ['first', 'waits', 'other', 'again', 'removed']
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(fn, label) {
  const end = Date.now() + 30_000
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) assert.fail(`timed out: ${label}`)
    await sleep(100)
  }
}

test('a failed download waits before it starts again', { timeout: 180_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-pin-retry-'))
  const testnet = await createTestnet(3)
  const { bootstrap } = testnet
  let pub = null
  let node = null
  t.after(async () => {
    await node?.close()
    await pub?.close()
    await testnet.destroy()
    t.mock.restoreAll()
    syncBuiltinESMExports()
    rmSync(dir, { recursive: true, force: true })
  })

  // While the disk is full, `reads` counts how often the engine asks. A loop that never lets go gets its room back
  // after a second, so that the test fails instead of standing still too.
  let full = false
  let reads = 0
  const { statfsSync } = fs
  t.mock.method(fs, 'statfsSync', (path) => {
    if (!full || !String(path).startsWith(join(dir, 'viewer'))) return statfsSync(path)
    if (++reads > 300 && Date.now() - full > 1000) full = false
    return { bavail: 0, bsize: 4096 }
  })
  syncBuiltinESMExports()
  const fill = () => {
    reads = 0
    full = Date.now()
  }

  // The timers of one minute run when a test says so.
  let minute = []
  const { setTimeout: start } = globalThis
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    const timer = start(fn, ms, ...args)
    if (ms === 60_000) minute.push({ fn, timer })
    return timer
  })
  const passMinute = () => {
    const due = minute.filter(({ timer }) => !timer._destroyed)
    minute = []
    for (const { fn, timer } of due) {
      clearTimeout(timer)
      fn()
    }
  }

  pub = await createNode({ storage: join(dir, 'pub'), bootstrap })
  node = await createNode({ storage: join(dir, 'viewer'), bootstrap })
  const films = {}
  for (const name of NAMES) {
    films[name] = await pub.publish(
      { id: `film:${name}`, title: name },
      Readable.from([randomBytes(BLOCKS * BLOB_BLOCK_SIZE)])
    )
  }
  await node.addSource(pub.status().channel)
  const keys = {}
  for (const name of NAMES) {
    const found = await until(async () => (await node.search(`film:${name}`))[0], `sees ${name}`)
    keys[name] = found.key
  }
  const held = async (name) => {
    const core = node.store.get({ key: Buffer.from(films[name].blobs, 'hex'), active: false })
    await core.ready()
    const blocks = await core.count(0, core.length)
    await core.close()
    return blocks
  }
  const whole = (name) => until(async () => (await held(name)) === BLOCKS, `${name} is whole`)
  // Starts a download that fails, because the disk is full.
  const fail = async (name) => {
    await node.pin(keys[name])
    fill()
    await until(() => reads > 0, `${name} asks for room`)
    await sleep(300)
  }

  await t.test('on a full disk, while the app goes on', async () => {
    let longest = 0
    let last = Date.now()
    const ticks = setInterval(() => {
      longest = Math.max(longest, Date.now() - last)
      last = Date.now()
    }, 20)
    await fail('first')
    await sleep(1500)
    clearInterval(ticks)
    assert.ok(longest < 700, `the app stood still for ${longest} ms`)
    assert.ok(reads < 50, `it asked for room ${reads} times`)
    full = false
    await sleep(500)
    assert.equal(await held('first'), 0, 'it waits')
    passMinute()
    await whole('first')
  })

  await t.test('and a new download starts at once', async () => {
    await fail('waits')
    full = false
    await node.pin(keys.other)
    await whole('other')
    await sleep(500)
    assert.equal(await held('waits'), 0, 'the end of the other one does not start it')
    passMinute()
    await whole('waits')
  })

  await t.test('unless the user asks again', async () => {
    await fail('again')
    full = false
    await node.pin(keys.again)
    await whole('again')
  })

  await t.test('and does not come back once the user removed it', async () => {
    await fail('removed')
    await node.pin(keys.removed, false)
    full = false
    passMinute()
    await sleep(1500)
    assert.equal(await held('removed'), 0)
  })
})
