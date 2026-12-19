// The Mac app's Pear OTA updater (worklet/updater-core.js) against a throwaway drive on a
// private hyperdht testnet (test/update-drive.mjs): it stages a newer app bundle, leaves
// alone a version that failed to start on this machine, and reports a minimum version that
// it is too old for.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'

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
  const updaters = []
  t.after(async () => {
    for (const updater of updaters) await updater.close()
    await drive.close()
    rmSync(dir, { recursive: true, force: true })
  })

  return {
    dir,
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
      updaters.push(updater)
      return {
        events,
        // The first `name` event, or the first error.
        next(name) {
          return new Promise((resolve) => {
            const check = () => {
              const event = events.find((e) => e.event === name || e.event === 'error')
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
    const updater = await follow('0.5.0', { skip: '0.5.1' })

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
