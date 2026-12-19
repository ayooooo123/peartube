// Once the Mac app has updated, its updater (worklet/updater-core.js) clears the files of every
// version from its store with hyperdrive's clearAll, and the next update downloads its whole
// bundle again: on a throwaway drive on a private hyperdht testnet (test/update-drive.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import Corestore from 'corestore'
import Hyperdrive from 'hyperdrive'
import { startUpdater } from '../worklet/updater-core.js'
import { createUpdateDrive, APP } from './update-drive.mjs'

// The updater's options for an app of `version` with its data in `dir` and its store in `store`.
function options({ dir, store }, drive, version) {
  return {
    dir,
    store,
    upgrade: drive.link,
    version,
    app: join(dir, 'PearTube.app'),
    name: 'PearTube.app',
    bootstrap: drive.bootstrap
  }
}

// Runs an updater for an app of `version` until it reports `updated` or an error, then closes it.
async function update(at, drive, version) {
  let report
  const reported = new Promise((resolve) => (report = resolve))
  const updater = await startUpdater(options(at, drive, version), (event) => {
    if (event.event === 'updated' || event.event === 'error') report(event)
  })
  try {
    return await reported
  } finally {
    await updater.close()
  }
}

// Starts and closes the updater of an app of `version` that has just updated: it clears as it
// starts, before it joins the swarm. What it reported of the clear.
async function clear(at, drive, version) {
  const events = []
  const updater = await startUpdater({ ...options(at, drive, version), clear: true }, (event) =>
    events.push(event)
  )
  await updater.close()
  return events.find(({ event }) => event === 'cleared' || event === 'error')
}

// `promise`, or a failure that names `what` once `ms` have passed.
async function within(promise, ms, what) {
  let timer
  const late = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took over ${ms} ms`)), ms)
  })
  try {
    return await Promise.race([promise, late])
  } finally {
    clearTimeout(timer)
  }
}

// The sha256 of every file under `root` but those under `own`.
function files(root, own) {
  const manifest = {}
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name)
    if (!entry.isFile() || own.some((dir) => path.startsWith(dir + sep))) continue
    manifest[relative(root, path)] = createHash('sha256').update(readFileSync(path)).digest('hex')
  }
  return manifest
}

test(
  'once the app has updated, the updater clears every version, and the next update still stages',
  { timeout: 120_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'peartube-updater-clear-'))
    const drive = await createUpdateDrive()
    t.after(async () => {
      await drive.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const at = { dir, store: join(dir, 'store') }
    // Resources of several blocks each, distinct in each version.
    const payload = 256 * 1024

    const first = await drive.publish('0.5.1', { payload })
    assert.equal((await update(at, drive, '0.5.0')).version, '0.5.1')
    const second = await drive.publish('0.5.2', { payload })
    assert.equal((await update(at, drive, '0.5.1')).version, '0.5.2')
    // 0.5.2 starts, and confirms the update (desktop/src/update.rs).
    const cleared = await clear(at, drive, '0.5.2')
    assert.equal(cleared?.event, 'cleared', cleared?.message)

    const store = new Corestore(at.store)
    try {
      const local = new Hyperdrive(store, drive.key)
      assert.equal(await local.checkout(first).has(`/${APP}`), false)
      assert.equal(await local.checkout(second).has(`/${APP}`), false)
    } finally {
      await store.close()
    }
    // The cost of clearing it all: the next update downloads the whole of its bundle.
    await drive.publish('0.5.3', { payload })
    assert.equal((await update(at, drive, '0.5.2')).version, '0.5.3')
  }
)

test(
  'with a purged cache, an updater that clears still stages the next update and closes',
  { timeout: 120_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'peartube-updater-purged-'))
    const drive = await createUpdateDrive()
    t.after(async () => {
      await drive.close()
      rmSync(dir, { recursive: true, force: true })
    })
    await drive.publish('0.5.1')
    // The app has just updated, and its cache folder was emptied: a fresh store, with no block
    // of the drive in it. The clear has nothing to clear, and must not wait for a block before
    // the swarm joins.
    const at = { dir, store: join(dir, 'store') }
    const events = []
    let report
    const reported = new Promise((resolve) => (report = resolve))
    const updater = await within(
      startUpdater({ ...options(at, drive, '0.5.0'), clear: true }, (event) => {
        events.push(event)
        if (event.event === 'updated' || event.event === 'error') report(event)
      }),
      30_000,
      'starting'
    )
    try {
      const staged = await within(reported, 60_000, 'staging the update')
      assert.equal(staged.event, 'updated', staged.message)
      assert.equal(staged.version, '0.5.1')
      assert.equal(
        events.some(({ event }) => event === 'cleared'),
        true
      )
    } finally {
      await within(updater.close(), 15_000, 'closing')
    }
  }
)

test(
  "updating and clearing leave the engine's store and the user's files as they were",
  { timeout: 120_000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'peartube-updater-home-'))
    const drive = await createUpdateDrive()
    t.after(async () => {
      await drive.close()
      rmSync(home, { recursive: true, force: true })
    })
    const data = join(home, 'Library/Application Support/PearTube')
    const caches = join(home, 'Library/Caches/PearTube')
    // As the app keeps them: the engine's stores, the app's other files and the user's, with
    // known bytes, beside the updater's own.
    const seeded = {
      'settings.json': [data, 'settings'],
      'trackers/list.json': [data, 'trackers'],
      'cast/devices.json': [data, 'cast'],
      'pear-runtime/update.log': [data, 'earlier'],
      'node/identity.json': [caches, 'identity'],
      'node/db/CURRENT': [caches, 'engine store'],
      'cast/state.json': [caches, 'cast state'],
      'Movies/PearTube/clip.mp4': [home, 'clip']
    }
    for (const [path, [root, bytes]] of Object.entries(seeded)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), bytes)
    }
    // The updater's own: the bundles it stages, and its Corestore.
    const own = [join(data, 'pear-runtime/next'), join(caches, 'pear-runtime/corestore')]
    const before = files(home, own)
    const at = { dir: data, store: join(caches, 'pear-runtime/corestore') }

    await drive.publish('0.5.1', { payload: 64 * 1024 })
    assert.equal((await update(at, drive, '0.5.0')).version, '0.5.1')
    await drive.publish('0.5.2', { payload: 64 * 1024 })
    assert.equal((await update(at, drive, '0.5.1')).version, '0.5.2')
    const cleared = await clear(at, drive, '0.5.2')
    assert.equal(cleared?.event, 'cleared', cleared?.message)

    assert.deepEqual(files(home, own), before)
  }
)
