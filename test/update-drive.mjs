// A throwaway upgrade drive for the Mac app's updater on a private hyperdht testnet. It
// publishes app bundles in pear-runtime-updater's layout. test/updater.test.js uses it, and
// the worklet test in desktop/src/update.rs runs it as a script:
//   node test/update-drive.mjs <version>
// publishes <version>, prints {"link", "bootstrap"} as one line of JSON, and closes once its
// stdin ends.
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import createTestnet from 'hyperdht/testnet.js'
import Corestore from 'corestore'
import Hyperdrive from 'hyperdrive'
import Hyperswarm from 'hyperswarm'
import hid from 'hypercore-id-encoding'

export const APP = join('by-arch', `${process.platform}-${process.arch}`, 'app', 'PearTube.app')
export const BINARY = join('Contents', 'MacOS', 'PearTube')
const PAYLOAD = `/${APP}/Contents/Resources/payload`

export async function createUpdateDrive() {
  const tmp = mkdtempSync(join(tmpdir(), 'peartube-update-drive-'))
  const testnet = await createTestnet(3)
  const store = new Corestore(tmp)
  const drive = new Hyperdrive(store)
  await drive.ready()
  const swarm = new Hyperswarm({ bootstrap: testnet.bootstrap })
  swarm.on('connection', (connection) => store.replicate(connection))
  await swarm.join(drive.discoveryKey, { client: false, server: true }).flushed()
  let stalled = null

  return {
    key: drive.key,
    link: `pear://${hid.encode(drive.key)}`,
    bootstrap: testnet.bootstrap.map(({ host, port }) => `${host}:${port}`),
    // One version in one append: the bundle, `payload` random bytes of resources if any
    // (distinct blocks, so nothing can be deduplicated), the minimum version if any, and
    // the manifest.
    async publish(version, { minver, payload } = {}) {
      const batch = drive.batch()
      await batch.put(`/${APP}/${BINARY}`, Buffer.from(`PearTube ${version}`))
      await batch.put(`/${APP}/Contents/Info.plist`, Buffer.from(`<plist>${version}</plist>`))
      if (payload) await batch.put(PAYLOAD, randomBytes(payload))
      if (minver)
        await batch.put('/pear.json', Buffer.from(JSON.stringify({ updates: { minver } })))
      await batch.put('/package.json', Buffer.from(JSON.stringify({ name: 'peartube', version })))
      await batch.flush()
      return drive.version
    },
    // Stops serving the drive, and leaves in its place a peer that knows its length but
    // holds only part of it: a reader waits forever for the rest. By default it holds no
    // blocks, so a reader stalls on the drive's metadata (pear.json, package.json). With
    // `payload`, it holds the whole drive except the resources payload past its first
    // `payload` blocks, so a reader stalls partway through the bundle.
    async stall({ payload } = {}) {
      const partial = new Corestore(join(tmp, 'partial'))
      const local = store.replicate(true)
      const remote = partial.replicate(false)
      local.pipe(remote).pipe(local)
      const db = partial.get({ key: drive.key })
      await db.update({ wait: true })
      if (payload !== undefined) {
        await db.download({ start: 0, end: db.length }).done()
        const blobs = await drive.getBlobs()
        const content = partial.get({ key: blobs.core.key })
        await content.update({ wait: true })
        const { blockOffset, blockLength } = (await drive.entry(PAYLOAD)).value.blob
        await content.download({ start: 0, end: blockOffset + payload }).done()
        await content.download({ start: blockOffset + blockLength, end: content.length }).done()
      }
      local.destroy()
      remote.destroy()
      for (const connection of swarm.connections) connection.destroy()
      await swarm.destroy()
      stalled = { partial, swarm: new Hyperswarm({ bootstrap: testnet.bootstrap }) }
      stalled.swarm.on('connection', (connection) => partial.replicate(connection))
      await stalled.swarm.join(drive.discoveryKey, { client: false, server: true }).flushed()
    },
    async close() {
      if (stalled !== null) {
        await stalled.swarm.destroy()
        await stalled.partial.close()
      }
      await swarm.destroy()
      await drive.close()
      await store.close()
      await testnet.destroy()
      rmSync(tmp, { recursive: true, force: true })
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const drive = await createUpdateDrive()
  await drive.publish(process.argv[2])
  process.stdout.write(JSON.stringify({ link: drive.link, bootstrap: drive.bootstrap }) + '\n')
  process.stdin.on('end', () => drive.close())
  process.stdin.resume()
}
