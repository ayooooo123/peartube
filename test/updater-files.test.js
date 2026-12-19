// The Mac app's updater (worklet/updater-core.js) writes only its own folders as it stages
// updates: on a throwaway drive on a private hyperdht testnet (test/update-drive.mjs). The
// helper that installs them (desktop/src/update.rs) has a test of its own like this one.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { startUpdater } from '../worklet/updater-core.js'
import { createUpdateDrive } from './update-drive.mjs'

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
  "updating leaves the engine's stores and the user's files as they were",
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
      'node/identity.json': [data, 'identity'],
      'trackers/list.json': [data, 'trackers'],
      'cast/devices.json': [data, 'cast'],
      'pear-runtime/update.log': [data, 'earlier'],
      'node/identity.json': [caches, 'cached identity'],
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

    assert.deepEqual(files(home, own), before)
  }
)
