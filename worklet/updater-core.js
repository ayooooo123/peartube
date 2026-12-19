// Pear OTA updates for the Mac app. pear-runtime-updater follows the upgrade drive
// and stages each newer app bundle under <dir>/pear-runtime/next; the app swaps it in
// when the user restarts (desktop/src/update.rs). worklet/updater.js runs this in its
// own worklet; it is a module of its own so that tests can run it under Node.
// https://github.com/holepunchto/pear-runtime-updater
import { join } from 'node:path'
import Corestore from 'corestore'
import Hyperswarm from 'hyperswarm'
import PearRuntimeUpdater from 'pear-runtime-updater'
import { arch, platform } from 'which-runtime'

/**
 * Follows the drive at `upgrade` and calls `emit` with each event, one plain object:
 *   { event: 'update-scheduled', delay }  a new version appeared: it is checked in `delay` ms
 *   { event: 'skipped', version }         the new version is `rejected`, so it is left alone
 *   { event: 'updating-progress', bytes } bytes of the new bundle downloaded so far
 *   { event: 'updated', version, app }    `app` is the new bundle, staged to swap in
 *   { event: 'minver-required', minver }  this version is too old to update in place
 *   { event: 'cleared' }                  `clear` cleared the files of every version
 *   { event: 'error', code, message }  `code` is the error's code, if it has one
 * The updater keeps its own Corestore at `store`, joins a client-only swarm, and stages
 * bundles under <dir>/pear-runtime. If it cannot start, it closes what it opened and throws.
 * @param {object} opts
 * @param {string} opts.dir the app's data folder: staged bundles must be on the app's volume
 * @param {string} opts.store the updater's Corestore folder, in a cache that backups skip
 * @param {string} opts.upgrade the pear:// link of the drive that publishes the app
 * @param {string} opts.version the running app's version
 * @param {string} opts.app the running app bundle
 * @param {string} opts.name the bundle's name in the drive: by-arch/<host>/app/<name>
 * @param {string} [opts.rejected] a version that failed to start on this machine
 * @param {boolean} [opts.clear] the app just updated: clear the files of every version
 * @param {Array<string|{host: string, port: number}>} [opts.bootstrap] DHT bootstrap nodes, for tests
 * @param {(event: object) => void} emit
 */
export async function startUpdater(
  { dir, store: storage, upgrade, version, app, name, rejected, clear, bootstrap },
  emit
) {
  const store = new Corestore(storage)
  // The updater's own session of the store: closing it cancels the updater's reads.
  const session = store.session()
  let updater = null
  let swarm = null
  let closing = null
  try {
    updater = new PearRuntimeUpdater({
      dir,
      upgrade,
      version,
      app,
      name,
      store: session,
      skipUpdate: rejected ? () => skips(updater.drive, rejected, emit) : null
    })
    // Reads that a close cancels fail: that is no error.
    updater.on('error', (err) => {
      if (closing === null) emit({ event: 'error', code: codeOf(err), message: err.message })
    })
    updater.on('update-scheduled', (delay) => emit({ event: 'update-scheduled', delay }))
    updater.on('updating-progress', (stats) =>
      emit({ event: 'updating-progress', bytes: stats.download.bytes })
    )
    updater.on('minver-required', ({ minver }) => emit({ event: 'minver-required', minver }))
    updater.on('updated', () =>
      emit({
        event: 'updated',
        // Undocumented upstream (the README names only `next`): safe while
        // pear-runtime-updater is pinned exactly; recheck it on each bump.
        version: updater.nextVersion,
        app: join(updater.next, 'by-arch', `${platform}-${arch}`, 'app', name)
      })
    )

    await updater.ready()
    // The app confirmed its first start on this version: until the next update, no version
    // here is read again. Clear the files of every version from the updater's drive, which
    // is all this Corestore holds (Library/Caches/PearTube/pear-runtime/corestore): no file
    // of the app, the engine's store or the user goes. The cost: the next update downloads
    // its whole bundle again, not only what changed. Before the swarm joins, so that no
    // download runs while it clears; clearAll reads nothing, so it waits for no peer.
    if (clear) {
      try {
        await updater.drive.clearAll()
        emit({ event: 'cleared' })
      } catch (err) {
        emit({
          event: 'error',
          code: codeOf(err),
          message: `clearing old versions: ${err.message}`
        })
      }
    }
    swarm = new Hyperswarm({ keyPair: await store.createKeyPair('pear-runtime'), bootstrap })
    swarm.on('connection', (connection) => store.replicate(connection))
    swarm.join(updater.drive.discoveryKey, { client: true, server: false })
  } catch (err) {
    closing = close(swarm, updater, session, store)
    await closing
    throw err
  }
  return {
    close() {
      closing ??= close(swarm, updater, session, store)
      return closing
    }
  }
}

// The updater's close waits for the update in progress, whose reads (metadata or bundle)
// wait for blocks that may never come. Closing its store session cancels those reads, so
// the update fails at once and the updater closes; then the swarm and the store.
async function close(swarm, updater, session, store) {
  try {
    const results = await Promise.allSettled([updater?.close(), session.close()])
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason
    }
  } finally {
    try {
      await swarm?.destroy()
    } finally {
      await store.close()
    }
  }
}

/** @returns {string | undefined} the error's code, when it is a string */
export function codeOf(err) {
  return typeof err?.code === 'string' ? err.code : undefined
}

// pear-runtime-updater asks before each check whether to skip it, without naming the
// version it would get: read the one the drive publishes now.
async function skips(drive, version, emit) {
  await drive.update()
  const manifest = await drive.get('/package.json')
  if (manifest === null || JSON.parse(manifest).version !== version) return false
  emit({ event: 'skipped', version })
  return true
}
