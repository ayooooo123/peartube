// Two folders that both write one log split a channel for good. A start can move an old store folder into `node/`, and
// an old folder that is only copied stays on disk. Each start here is a process of its own, so it can be killed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync
} from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import CoreStorage from 'hypercore-storage'
import b4a from 'b4a'
import { LOCAL_DB_CF } from '../src/node/local-db.js'

// Synthetic account seed.
const ACCOUNT = '44'.repeat(32)

// opts: `dir` is opened as it is; `root` starts as an app does, on root/node with an old folder in root/trackers.
// `add` publishes a title, `reclaim` copies the old folder, `hold` keeps the node open, and `killAt` kills the process
// at that change to the file system. `guest`: the node publishes on its first channel and gets the account after that.
// Prints one JSON line.
const CHILD = `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { Readable } from 'node:stream'
const o = JSON.parse(process.argv[1])
let steps = 0
let reopens = 0
for (const name of ['mkdirSync', 'openSync', 'renameSync', 'rmdirSync', 'rmSync', 'unlinkSync', 'writeFileSync']) {
  const real = fs[name]
  fs[name] = (...args) => {
    if (name === 'unlinkSync' && String(args[0]).endsWith('CORESTORE')) reopens++
    if (steps++ === o.killAt) process.kill(process.pid, 'SIGKILL')
    return real(...args)
  }
}
const { createNode } = await import('./src/index.js')
const { openStartStorage } = await import('./worklet/helpers.js')
syncBuiltinESMExports()
steps = 0
const storage = o.dir || join(o.root, 'node')
if (o.root) openStartStorage(storage, { masterSeed: '${ACCOUNT}' })
let out
try {
  const node = await createNode({ storage, bootstrap: [], ...(o.guest ? {} : { masterSeed: '${ACCOUNT}' }) })
  const add = async (id) => node.append(await node.put({ id, title: id }, Readable.from([Buffer.alloc(9000, id)])))
  if (o.add) await add(o.add)
  if (o.reclaim) await node.reclaimLegacyStorage({ legacyDirs: [join(o.root, 'trackers', 'old')] })
  if (o.hold) {
    console.log(JSON.stringify({ held: true }))
    await new Promise((resolve) => process.stdin.once('data', resolve))
    await add(o.hold)
  }
  const titles = []
  for (const id of ['imdb:tt1', 'imdb:tt2', 'imdb:tt3']) if ((await node.search(id)).length === 1) titles.push(id)
  if (o.guest) await node.claimWithSeed('${ACCOUNT}')
  await node.close()
  out = { reopens, steps, titles }
} catch (err) {
  out = { error: err.message, reopens, steps }
}
fs.writeSync(1, JSON.stringify(out) + '\\n')
process.exit(0)
`

function child(opts) {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const proc = spawn(process.execPath, ['--input-type=module', '-e', CHILD, JSON.stringify(opts)], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let text = ''
  let errors = ''
  proc.stderr.on('data', (chunk) => (errors += chunk))
  const held = new Promise((resolve) =>
    proc.stdout.on('data', (chunk) => {
      text += chunk
      if (text.includes('"held"')) resolve()
    })
  )
  const done = new Promise((resolve) =>
    proc.on('close', (code, signal) => {
      if (signal) return resolve({ killed: true })
      const line = text.trim().split('\n').at(-1)
      resolve(line.startsWith('{') ? JSON.parse(line) : { error: errors || `exit ${code}` })
    })
  )
  return { proc, held, done }
}
const run = (opts) => child(opts).done

const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-one-writer-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// Every log of a store that holds blocks, with its length. A look for a named log leaves an empty one.
async function logs(dir) {
  const storage = new CoreStorage(join(dir, 'corestore'), { columnFamilies: [LOCAL_DB_CF] })
  await storage.ready()
  const out = {}
  try {
    for await (const { discoveryKey } of storage.createCoreStream()) {
      const info = await storage.getInfo(discoveryKey, { auth: false, head: true, hints: false })
      if (info?.head?.length) out[b4a.toString(discoveryKey, 'hex')] = info.head.length
    }
  } finally {
    await storage.close()
  }
  return out
}

function hashes(dir) {
  const out = {}
  for (const f of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!f.isFile()) continue
    const path = join(f.parentPath, f.name)
    out[path.slice(dir.length)] = createHash('sha256').update(readFileSync(path)).digest('hex')
  }
  return out
}

const oldOf = (root) => join(root, 'trackers', 'old')
const nodeOf = (root) => join(root, 'node')
const stores = (root) =>
  [oldOf(root), nodeOf(root)].filter((dir) => existsSync(join(dir, 'corestore')))

// An app folder whose only store is the old one, with the first title.
async function beforeUpdate(t, guest = false) {
  const root = tmp(t)
  mkdirSync(join(root, 'trackers'))
  const old = await run({ dir: oldOf(root), add: 'imdb:tt1', guest })
  assert.deepEqual(old.titles, ['imdb:tt1'], JSON.stringify(old))
  return root
}

// An app folder that already runs on `node/`, with the old folder beside it.
async function beside(t, guest = true) {
  const root = await beforeUpdate(t, guest)
  assert.deepEqual((await run({ dir: nodeOf(root), add: 'imdb:tt2' })).titles, ['imdb:tt2'])
  return root
}

const atLeast = (after, before, label) => {
  for (const [key, length] of Object.entries(before)) {
    assert.ok(
      after[key] >= length,
      `${label}: log ${key.slice(0, 8)} has ${after[key]} of ${length}`
    )
  }
}

test('control: a copied store reaches the reopen path', async (t) => {
  const root = await beforeUpdate(t)
  cpSync(oldOf(root), join(root, 'copy'), { recursive: true })
  const res = await run({ dir: join(root, 'copy') })
  assert.deepEqual(res.titles, ['imdb:tt1'])
  assert.ok(res.reopens > 0, JSON.stringify(res))
})

test('the start moves the same folder, and its store opens without the reopen path', async (t) => {
  const root = await beforeUpdate(t)
  const before = await logs(oldOf(root))
  const inode = statSync(join(oldOf(root), 'corestore')).ino
  const res = await run({ root })
  assert.deepEqual([res.titles, res.reopens], [['imdb:tt1'], 0], JSON.stringify(res))
  assert.equal(statSync(join(nodeOf(root), 'corestore')).ino, inode)
  assert.deepEqual(stores(root), [nodeOf(root)])
  atLeast(await logs(nodeOf(root)), before, 'moved')
})

// Every step of the move itself, then samples of the start after it.
const nextKill = (step) => step + (step < 8 ? 1 : 16)

test('a kill at any step of the move leaves one store, and the next start opens its full log', async (t) => {
  let kills = 0
  for (let step = 0; ; step = nextKill(step), kills++) {
    const root = await beforeUpdate(t)
    mkdirSync(nodeOf(root))
    const before = await logs(oldOf(root))
    const res = await run({ root, killAt: step })
    assert.equal(stores(root).length, 1, `step ${step}`)
    const next = await run({ root })
    assert.deepEqual([next.titles, next.reopens], [['imdb:tt1'], 0], `step ${step}`)
    assert.deepEqual(stores(root), [nodeOf(root)], `step ${step}`)
    atLeast(await logs(nodeOf(root)), before, `step ${step}`)
    if (!res.killed) break
  }
  t.diagnostic(`${kills} kills`)
  assert.ok(kills >= 3, `control: ${kills} kills`)
})

test('while the old app still runs, a start cannot open the store that it moved', async (t) => {
  const root = await beforeUpdate(t)
  const oldApp = child({ dir: oldOf(root), hold: 'imdb:tt2' })
  await oldApp.held
  const during = await run({ root })
  t.diagnostic(`second start: ${during.error}`)
  assert.ok(during.error, 'the second writer is refused')
  assert.equal(during.reopens, 0)
  assert.equal(stores(root).length, 1)
  oldApp.proc.stdin.write('go')
  assert.ok((await oldApp.done).titles.includes('imdb:tt2'), 'the old app wrote until it closed')
  assert.equal(stores(root).length, 1)
  const next = await run({ root })
  assert.deepEqual([next.titles, next.reopens], [['imdb:tt1', 'imdb:tt2'], 0])
})

// Both folders hold a log of the same channel when the account was already in the old one. Its titles are not copied.
for (const [layout, guest, titles] of [
  ['an older channel', true, ['imdb:tt1', 'imdb:tt2']],
  ['the same channel', false, ['imdb:tt2']]
]) {
  test(`the copy writes to no log of the old folder, and later starts do not open it: ${layout}`, async (t) => {
    const root = await beside(t, guest)
    const before = await logs(oldOf(root))
    const first = await run({ root, reclaim: true })
    assert.deepEqual([first.titles, first.reopens], [titles, 0], JSON.stringify(first))
    // An opened database changes its own files; check before `logs` opens the old store.
    const closed = hashes(oldOf(root))
    for (let i = 0; i < 2; i++) {
      const later = await run({ root, reclaim: true, add: i ? null : 'imdb:tt3' })
      assert.deepEqual(later.titles, [...titles, 'imdb:tt3'], JSON.stringify(later))
    }
    assert.deepEqual(hashes(oldOf(root)), closed)
    assert.deepEqual(await logs(oldOf(root)), before)
    assert.notDeepEqual(hashes(oldOf(root)), closed, 'control: an open shows')
  })
}

test('a kill during the copy writes to no log of the old folder', async (t) => {
  let kills = 0
  for (let step = 0; ; step += 12, kills++) {
    const root = await beside(t)
    const [old, active] = [await logs(oldOf(root)), await logs(nodeOf(root))]
    const res = await run({ root, reclaim: true, killAt: step })
    assert.deepEqual(await logs(oldOf(root)), old, `step ${step}`)
    const next = await run({ root, reclaim: true })
    assert.deepEqual([next.titles, next.reopens], [['imdb:tt1', 'imdb:tt2'], 0], `step ${step}`)
    assert.deepEqual(await logs(oldOf(root)), old, `step ${step}`)
    atLeast(await logs(nodeOf(root)), active, `step ${step}`)
    if (!res.killed) break
  }
  t.diagnostic(`${kills} kills`)
  assert.ok(kills >= 3, `control: ${kills} kills`)
})

test('while the old app runs on the old folder, the copy waits for a later start', async (t) => {
  const root = tmp(t)
  mkdirSync(join(root, 'trackers'))
  const oldApp = child({ dir: oldOf(root), guest: true, add: 'imdb:tt1', hold: 'imdb:tt3' })
  await oldApp.held
  mkdirSync(nodeOf(root))
  assert.deepEqual((await run({ dir: nodeOf(root), add: 'imdb:tt2' })).titles, ['imdb:tt2'])
  assert.deepEqual((await run({ root, reclaim: true })).titles, ['imdb:tt2'])
  oldApp.proc.stdin.write('go')
  assert.ok((await oldApp.done).titles.includes('imdb:tt3'))
  assert.deepEqual((await run({ root, reclaim: true })).titles, [
    'imdb:tt1',
    'imdb:tt2',
    'imdb:tt3'
  ])
})
