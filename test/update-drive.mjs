// A throwaway upgrade drive for the Mac app's updater on a private hyperdht testnet. It
// publishes app bundles in pear-runtime-updater's layout. test/updater.test.js uses it, and
// the worklet test in desktop/src/update.rs runs it as a script:
//   node test/update-drive.mjs <version>
// publishes <version>, prints {"link", "bootstrap"} as one line of JSON, and closes once its
// stdin ends.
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

export async function createUpdateDrive() {
  const tmp = mkdtempSync(join(tmpdir(), 'peartube-update-drive-'))
  const testnet = await createTestnet(3)
  const store = new Corestore(tmp)
  const drive = new Hyperdrive(store)
  await drive.ready()
  const swarm = new Hyperswarm({ bootstrap: testnet.bootstrap })
  swarm.on('connection', (connection) => store.replicate(connection))
  await swarm.join(drive.discoveryKey, { client: false, server: true }).flushed()

  return {
    link: `pear://${hid.encode(drive.key)}`,
    bootstrap: testnet.bootstrap.map(({ host, port }) => `${host}:${port}`),
    // One version in one append: the bundle, `payload` bytes of resources if any, the
    // minimum version if any, and the manifest.
    async publish(version, { minver, payload } = {}) {
      const batch = drive.batch()
      await batch.put(`/${APP}/${BINARY}`, Buffer.from(`PearTube ${version}`))
      await batch.put(`/${APP}/Contents/Info.plist`, Buffer.from(`<plist>${version}</plist>`))
      if (payload) await batch.put(`/${APP}/Contents/Resources/payload`, Buffer.alloc(payload))
      if (minver)
        await batch.put('/pear.json', Buffer.from(JSON.stringify({ updates: { minver } })))
      await batch.put('/package.json', Buffer.from(JSON.stringify({ name: 'peartube', version })))
      await batch.flush()
    },
    // Stops serving the drive at once: what a reader has not downloaded yet never arrives.
    async offline() {
      for (const connection of swarm.connections) connection.destroy()
      await swarm.destroy()
    },
    async close() {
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
