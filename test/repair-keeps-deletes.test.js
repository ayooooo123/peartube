// A finished save whose title is in no list was announced again at a start or a resume, on apps and on relays. For a
// title that the person had deleted on another device, that made it public again, for good. The repair now announces
// only a save that was certainly never in the channel.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import b4a from 'b4a'
import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import createTestnet from 'hyperdht/testnet.js'
import { createAcquirer } from '../src/acquire.js'
import { createNode } from '../src/index.js'
import { mnemonicToMasterSeed } from '../src/mnemonic.js'
import { LOCAL_DB_CF } from '../src/node/local-db.js'

const seedOf = (phrase) => b4a.toString(mnemonicToMasterSeed(phrase), 'hex')
const SEED = seedOf(
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
)
const OTHER_SEED = seedOf(
  'legal winner thank year wave sausage worth useful legal winner thank yellow'
)

async function until(fn, label) {
  for (const end = Date.now() + 30_000; Date.now() < end;) {
    if (await fn()) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`timed out: ${label}`)
}

async function world(t) {
  const testnet = await createTestnet(3)
  const root = mkdtempSync(join(tmpdir(), 'pt-repair-'))
  const open = new Set()
  t.after(async () => {
    for (const node of open) await node.close().catch(() => {})
    await testnet.destroy()
    rmSync(root, { recursive: true, force: true })
  })
  const node = async (name, opts) => {
    const created = await createNode({
      storage: join(root, name),
      bootstrap: testnet.bootstrap,
      ...opts
    })
    open.add(created)
    return created
  }
  const close = async (n) => {
    open.delete(n)
    await n.close()
  }
  return { root, node, close, jobsFile: join(root, 'phone', 'jobs.json') }
}

const put = (node, id, title) =>
  node.put({ id, title }, Readable.from([randomBytes(64 * 1024 + 7)]))
const titles = async (node) => (await node.search()).map((entry) => entry.title)

// As v0.5.0 left it: done, with no word on whether the announce was seen in the list.
const savedJob = (op) => ({
  jobId: randomUUID(),
  id: op.id,
  title: op.title,
  plugin: 'http-acquire',
  channel: true,
  private: false,
  status: 'done',
  created: Date.now(),
  announce: op,
  source: null
})

// Runs the repair of one start and one resume. Resolves with the titles that it announced.
async function repair(node, jobsFile, overrides = {}) {
  const announced = []
  const acquirer = createAcquirer(
    {
      ...node,
      append: (op, ...rest) => {
        announced.push(op.title)
        return node.append(op, ...rest)
      },
      ...overrides
    },
    jobsFile
  )
  const settle = () => new Promise((resolve) => setTimeout(resolve, 1500))
  await settle()
  acquirer.kick()
  await settle()
  acquirer.close()
  return announced
}

test('a title deleted on another device stays deleted, for followers too, at every start and resume', async (t) => {
  const { node, close, jobsFile } = await world(t)
  let phone = await node('phone', { masterSeed: SEED })
  const channel = phone.status().channel
  const op = await put(phone, 'imdb:tt1', 'Deleted')
  await phone.append(op)
  const kept = await put(phone, 'imdb:tt2', 'Kept')
  await phone.append(kept)
  const second = await node('second', { masterSeed: SEED, tracker: channel, join: true })
  const follower = await node('follower', { sources: [{ key: channel, kind: 'channel' }] })
  await until(
    async () => second.identity && (await titles(second)).includes('Deleted'),
    'the list on the second device'
  )
  await until(async () => (await titles(follower)).includes('Kept'), 'the follower sees the list')
  await second.claimWithSeed(SEED, { alias: 'second' })
  await second.remove((await second.search('imdb:tt1'))[0].key)
  await until(async () => !(await titles(phone)).includes('Deleted'), 'the delete on the phone')

  writeFileSync(jobsFile, JSON.stringify([savedJob(op), savedJob(kept)]))
  for (let start = 0; start < 3; start++) {
    assert.deepEqual(await repair(phone, jobsFile), [], `start ${start}`)
    assert.deepEqual(await titles(phone), ['Kept'])
    assert.deepEqual(await titles(follower), ['Kept'])
    await close(phone)
    phone = await node('phone', { masterSeed: SEED })
  }

  // Saved again here as private: only the private entry exists, and the old public save does not come back.
  const secret = await phone.put(
    { id: 'imdb:tt1', title: 'Deleted', private: true },
    Readable.from([randomBytes(9000)])
  )
  await phone.append(secret)
  writeFileSync(jobsFile, JSON.stringify([savedJob(op)]))
  assert.deepEqual(await repair(phone, jobsFile), [])
  assert.equal(
    (await phone.search('imdb:tt1')).every((entry) => entry.private),
    true
  )
})

test('a save that was never announced is announced once, and a later delete reaches it', async (t) => {
  const { node, close, jobsFile } = await world(t)
  let phone = await node('phone', { masterSeed: SEED })
  const channel = phone.status().channel
  const op = await put(phone, 'imdb:tt1', 'Lost announce')
  writeFileSync(jobsFile, JSON.stringify([savedJob(op)]))
  assert.deepEqual(await repair(phone, jobsFile), ['Lost announce'])
  assert.deepEqual(await titles(phone), ['Lost announce'])

  const second = await node('second', { masterSeed: SEED, tracker: channel, join: true })
  await until(async () => (await titles(second)).includes('Lost announce'), 'the repaired title')
  await second.claimWithSeed(SEED, { alias: 'second' })
  await second.remove((await second.search('imdb:tt1'))[0].key)
  await until(async () => (await titles(phone)).length === 0, 'the delete on the phone')
  // As if the process died before it saved that the announce was seen.
  writeFileSync(jobsFile, JSON.stringify([savedJob(op)]))
  await close(phone)
  phone = await node('phone', { masterSeed: SEED })
  assert.deepEqual(await repair(phone, jobsFile), [])
  assert.deepEqual(await titles(phone), [])
})

test('a relay whose list fails or is not complete at the start announces none of its many saves', async (t) => {
  const { node, jobsFile } = await world(t)
  const relay = await node('phone', {})
  const jobs = []
  for (let i = 0; i < 40; i++) {
    const op = await put(relay, `imdb:tt${100 + i}`, `Save ${i}`)
    await relay.append(op)
    jobs.push(savedJob(op))
  }
  const lists = { fails: () => Promise.reject(new Error('timeout')), 'is empty': async () => [] }
  for (const [label, search] of Object.entries(lists)) {
    writeFileSync(jobsFile, JSON.stringify(jobs))
    assert.deepEqual(await repair(relay, jobsFile, { search }), [], label)
  }
})

test('a save of the channel used before is not announced in the channel of another account', async (t) => {
  const { node, close, jobsFile } = await world(t)
  const other = await node('other', { masterSeed: OTHER_SEED })
  const tracker = other.status().channel
  let phone = await node('phone', {})
  const op = await put(phone, 'imdb:tt1', 'Of the old account')
  await close(phone)
  phone = await node('phone', { masterSeed: OTHER_SEED, tracker, join: true })
  await phone.claimWithSeed(OTHER_SEED, { alias: 'phone' })
  assert.equal(phone.status().channel, tracker)
  writeFileSync(jobsFile, JSON.stringify([savedJob(op)]))
  assert.deepEqual(await repair(phone, jobsFile), [])
  assert.equal(JSON.parse(readFileSync(jobsFile, 'utf8'))[0].announcedVerified, undefined)
  assert.deepEqual(await titles(other), [])
})

for (const moment of ['before the check at the write', 'while that check waits for its turn']) {
  test(`a title announced and deleted between the scan and the write stays deleted: ${moment}`, async (t) => {
    const { node, jobsFile } = await world(t)
    const phone = await node('phone', { masterSeed: SEED })
    const second = await node('second', {
      masterSeed: SEED,
      tracker: phone.status().channel,
      join: true
    })
    await second.claimWithSeed(SEED, { alias: 'second' })
    const op = await put(phone, 'imdb:tt1', 'Deleted')
    writeFileSync(jobsFile, JSON.stringify([savedJob(op)]))
    const deleted = async () => {
      await until(async () => (await titles(second)).includes('Deleted'), 'the title to delete')
      await second.remove((await second.search('imdb:tt1'))[0].key)
      await until(async () => (await titles(phone)).length === 0, 'the delete on the phone')
    }
    let writes = 0
    await repair(phone, jobsFile, {
      append: async (repaired, opts) => {
        const first = phone.append(op)
        if (moment.startsWith('before')) {
          await first
          await deleted()
        }
        const write = phone.append(repaired, opts).then(() => writes++)
        await Promise.all([write.catch(() => {}), first])
        if (!moment.startsWith('before')) await deleted()
        return write
      }
    })
    assert.equal(writes, 0)
    assert.deepEqual([await titles(phone), await titles(second)], [[], []])
  })
}

test('after a stay in a channel that this device joined, nothing is announced', async (t) => {
  const { node, close, jobsFile } = await world(t)
  const other = await node('other', { masterSeed: OTHER_SEED })
  let phone = await node('phone', {
    masterSeed: OTHER_SEED,
    tracker: other.status().channel,
    join: true
  })
  await phone.claimWithSeed(OTHER_SEED, { alias: 'phone' })
  await phone.append(await put(phone, 'imdb:tt1', 'In the joined channel'))
  const lost = await put(phone, 'imdb:tt2', 'Unknown')
  await close(phone)
  phone = await node('phone', { masterSeed: SEED })
  assert.notEqual(phone.status().channel, other.status().channel)
  writeFileSync(jobsFile, JSON.stringify([savedJob(lost)]))
  assert.deepEqual(await repair(phone, jobsFile), [])
})

test('the own logs prove nothing when the list knows more of them than this device', async (t) => {
  const { node, jobsFile } = await world(t)
  const phone = await node('phone', { masterSeed: SEED })
  await phone.append(await put(phone, 'imdb:tt1', 'Announced'))
  const lost = await put(phone, 'imdb:tt2', 'Unknown')
  const { system } = phone.channel
  const get = system.get.bind(system)
  system.get = async (key) => {
    const known = await get(key)
    return known && Object.create(known, { length: { value: known.length + 9 } })
  }
  writeFileSync(jobsFile, JSON.stringify([savedJob(lost)]))
  assert.deepEqual(await repair(phone, jobsFile), [])
})

test('with a hole in the log of this device, nothing is announced and the save stays as it is', async (t) => {
  const { root, node, close, jobsFile } = await world(t)
  let phone = await node('phone', { masterSeed: SEED })
  await phone.append(await put(phone, 'imdb:tt1', 'Announced'))
  const lost = await put(phone, 'imdb:tt2', 'Unknown')
  const { writer } = await phone.identity()
  await close(phone)
  const store = new Corestore(
    new CoreStorage(join(root, 'phone', 'corestore'), { columnFamilies: [LOCAL_DB_CF] })
  )
  const log = store.get({ key: b4a.from(writer, 'hex') })
  await log.ready()
  await log.clear(0, 1)
  await store.close()
  phone = await node('phone', { masterSeed: SEED })
  writeFileSync(jobsFile, JSON.stringify([savedJob(lost)]))
  assert.deepEqual(await repair(phone, jobsFile), [])
  assert.equal(JSON.parse(readFileSync(jobsFile, 'utf8'))[0].announcedVerified, undefined)
})
