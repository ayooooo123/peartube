// Puts a film and a song into the own channel of a new node storage, for desktop/tests/ipc_media_read.rs. The last
// line that it prints is that channel.
//   node test/seed-library.mjs <storage dir> <film> <song>
import { createReadStream } from 'node:fs'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

const [storage, film, song] = process.argv.slice(2)
const testnet = await createTestnet(1)
const node = await createNode({ storage, bootstrap: testnet.bootstrap })
await node.publish({ id: 'imdb:tt0000001', title: 'Demo Film.mp4' }, createReadStream(film))
await node.publish(
  {
    id: 'album:demo:s01e01',
    title: 'Demo Album',
    music: { title: 'Demo Track', artist: 'Demo Artist' }
  },
  createReadStream(song)
)
const { channel } = node.status()
await node.close()
await testnet.destroy()
console.log(channel)
