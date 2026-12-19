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
 *   { event: 'skipped', version }         the new version is `skip`, so it is left alone
 *   { event: 'updating-progress', bytes } bytes of the new bundle downloaded so far
 *   { event: 'updated', version, app }    `app` is the new bundle, staged to swap in
 *   { event: 'minver-required', minver }  this version is too old to update in place
 *   { event: 'error', message }
 * The updater keeps its own Corestore and client-only swarm under <dir>/pear-runtime.
 * @param {object} opts
 * @param {string} opts.dir the app's data folder
 * @param {string} opts.upgrade the pear:// link of the drive that publishes the app
 * @param {string} opts.version the running app's version
 * @param {string} opts.app the running app bundle
 * @param {string} opts.name the bundle's name in the drive: by-arch/<host>/app/<name>
 * @param {string} [opts.skip] a version that failed to start on this machine
 * @param {Array<string|{host: string, port: number}>} [opts.bootstrap] DHT bootstrap nodes, for tests
 * @param {(event: object) => void} emit
 */
export async function startUpdater({ dir, upgrade, version, app, name, skip, bootstrap }, emit) {
  const store = new Corestore(join(dir, 'pear-runtime', 'corestore'))
  const updater = new PearRuntimeUpdater({
    dir,
    upgrade,
    version,
    app,
    name,
    store,
    skipUpdate: skip ? () => skips(updater.drive, skip, emit) : null
  })
  updater.on('error', (err) => emit({ event: 'error', message: err.message }))
  updater.on('update-scheduled', (delay) => emit({ event: 'update-scheduled', delay }))
  updater.on('updating-progress', (stats) =>
    emit({ event: 'updating-progress', bytes: stats.download.bytes })
  )
  updater.on('minver-required', ({ minver }) => emit({ event: 'minver-required', minver }))
  updater.on('updated', () =>
    emit({
      event: 'updated',
      version: updater.nextVersion,
      app: join(updater.next, 'by-arch', `${platform}-${arch}`, 'app', name)
    })
  )

  await updater.ready()
  const swarm = new Hyperswarm({ keyPair: await store.createKeyPair('pear-runtime'), bootstrap })
  swarm.on('connection', (connection) => store.replicate(connection))
  swarm.join(updater.drive.discoveryKey, { client: true, server: false })
  return {
    async close() {
      await swarm.destroy()
      await updater.close()
      await store.close()
    }
  }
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
