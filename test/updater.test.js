// The Mac app's Pear OTA updater (worklet/updater-core.js) against a throwaway drive on a
// private hyperdht testnet (test/update-drive.mjs): it stages a newer app bundle, leaves
// alone a version that failed to start on this machine, reports a minimum version that
// it is too old for, and closes its store when it closes or cannot start.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import Corestore from 'corestore'

const CORE = new URL('../worklet/updater-core.js', import.meta.url)

// The updater, its dependencies and the drive fixture are new: import them once the updater
// exists, so that without it the test fails by assertion.
async function setup(t) {
  assert.ok(existsSync(CORE), 'worklet/updater-core.js runs the Mac app updater')
  const [{ startUpdater }, { createUpdateDrive, APP, BINARY }] = await Promise.all([
    import(CORE.href),
    import('./update-drive.mjs')
  ])
  const dir = mkdtempSync(join(tmpdir(), 'peartube-updater-'))
  const drive = await createUpdateDrive()
  const store = join(dir, 'store')
  const updaters = new Set()
  t.after(async () => {
    for (const updater of updaters) await updater.close()
    await drive.close()
    rmSync(dir, { recursive: true, force: true })
  })

  return {
    dir,
    store,
    drive,
    APP,
    BINARY,
    // Runs an updater for an app of `version` at <dir>/PearTube.app and records its events.
    async follow(version, opts = {}) {
      const events = []
      const checks = new Set()
      const updater = await startUpdater(
        {
          dir,
          store,
          upgrade: drive.link,
          version,
          app: join(dir, 'PearTube.app'),
          name: 'PearTube.app',
          bootstrap: drive.bootstrap,
          ...opts
        },
        (event) => {
          events.push(event)
          for (const check of checks) check()
        }
      )
      updaters.add(updater)
      return {
        events,
        close() {
          updaters.delete(updater)
          return updater.close()
        },
        // The first `name` event, or the first error.
        next(name, matches = () => true) {
          return new Promise((resolve) => {
            const check = () => {
              const event = events.find(
                (e) => (e.event === name && matches(e)) || e.event === 'error'
              )
              if (!event) return
              checks.delete(check)
              resolve(event)
            }
            checks.add(check)
            check()
          })
        }
      }
    }
  }
}

test(
  'the updater stages a newer app bundle from the upgrade drive',
  { timeout: 60_000 },
  async (t) => {
    const { dir, drive, APP, BINARY, follow } = await setup(t)
    await drive.publish('0.5.1')
    const updater = await follow('0.5.0')

    const updated = await updater.next('updated')
    assert.equal(updated.event, 'updated', updated.message)
    assert.equal(updated.version, '0.5.1')
    assert.ok(updated.app.startsWith(join(dir, 'pear-runtime', 'next') + sep), updated.app)
    assert.ok(updated.app.endsWith(sep + APP), updated.app)
    assert.equal(readFileSync(join(updated.app, BINARY), 'utf8'), 'PearTube 0.5.1')
  }
)

test(
  'the updater skips a version that failed to start here, and stages the next one',
  { timeout: 60_000 },
  async (t) => {
    const { drive, BINARY, follow } = await setup(t)
    await drive.publish('0.5.1')
    const updater = await follow('0.5.0', { rejected: '0.5.1' })

    assert.deepEqual(await updater.next('skipped'), { event: 'skipped', version: '0.5.1' })
    await drive.publish('0.5.2')
    const updated = await updater.next('updated')
    assert.equal(updated.event, 'updated', updated.message)
    assert.equal(readFileSync(join(updated.app, BINARY), 'utf8'), 'PearTube 0.5.2')
    assert.deepEqual(
      updater.events.filter((e) => e.event === 'updated').map((e) => e.version),
      ['0.5.2']
    )
  }
)

test(
  'the updater reports a minimum version that this one is too old for',
  { timeout: 60_000 },
  async (t) => {
    const { drive, follow } = await setup(t)
    await drive.publish('0.6.0', { minver: '0.6.0' })
    const updater = await follow('0.5.0')

    assert.deepEqual(await updater.next('minver-required'), {
      event: 'minver-required',
      minver: '0.6.0'
    })
    assert.equal(
      updater.events.some((e) => e.event === 'updated'),
      false
    )
  }
)

// RocksDB refuses a second open of a store in the same process: the store reopens only if
// the updater closed it.
async function reopens(store) {
  const reopened = new Corestore(store)
  await reopened.ready()
  await reopened.close()
}

test('the updater closes its store when it closes', { timeout: 60_000 }, async (t) => {
  const { store, drive, follow } = await setup(t)
  await drive.publish('0.5.1')
  const updater = await follow('0.5.0')

  const updated = await updater.next('updated')
  assert.equal(updated.event, 'updated', updated.message)
  await updater.close()
  await reopens(store)
})

test('the updater closes its store when it cannot start', { timeout: 60_000 }, async (t) => {
  const { dir, store, drive } = await setup(t)
  const { startUpdater } = await import(CORE.href)
  // A data folder that is a file: the updater opens its store, then fails to clear
  // <dir>/pear-runtime/next.
  const file = join(dir, 'not-a-folder')
  writeFileSync(file, '')
  await assert.rejects(
    startUpdater(
      {
        dir: file,
        store,
        upgrade: drive.link,
        version: '0.5.0',
        app: join(dir, 'PearTube.app'),
        name: 'PearTube.app',
        bootstrap: drive.bootstrap
      },
      () => {}
    ),
    { code: 'ENOTDIR' }
  )
  await reopens(store)
})

// The app terminates an updater that has not closed within 5 s, its store still open.
async function closesWithin(updater, ms) {
  let timer
  const closed = await Promise.race([
    updater.close().then(() => true),
    new Promise((resolve) => (timer = setTimeout(resolve, ms, false)))
  ])
  clearTimeout(timer)
  assert.ok(closed, `the updater did not close within ${ms} ms`)
}

test(
  'the updater closes at once while it waits for the update metadata',
  { timeout: 60_000 },
  async (t) => {
    const { store, drive, follow } = await setup(t)
    await drive.publish('0.5.1')
    await drive.stall()
    const updater = await follow('0.5.0')

    const scheduled = await updater.next('update-scheduled')
    assert.equal(scheduled.event, 'update-scheduled', scheduled.message)
    // Let the zero-delay boot check request the missing index.
    await new Promise((resolve) => setTimeout(resolve, 1000))
    assert.equal(
      updater.events.some((e) => e.event !== 'update-scheduled'),
      false,
      'the updater still waits for the metadata'
    )
    await closesWithin(updater, 1000)
    await reopens(store)
  }
)

test(
  'the updater closes at once while part of the bundle has downloaded',
  { timeout: 60_000 },
  async (t) => {
    const { store, drive, follow } = await setup(t)
    await drive.publish('0.5.1', { payload: 4 * 1024 * 1024 })
    await drive.stall({ payload: 16 })
    const updater = await follow('0.5.0')

    const progress = await updater.next('updating-progress', (e) => e.bytes >= 1024 * 1024)
    assert.equal(progress.event, 'updating-progress', progress.message)
    assert.ok(progress.bytes < 4 * 1024 * 1024)
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(
      updater.events.some((e) => e.event === 'updated' || e.event === 'error'),
      false,
      'the bundle is still downloading'
    )
    await closesWithin(updater, 1000)
    await reopens(store)
  }
)
