// Puts one file into the own channel of a new node storage, for desktop/tests/ipc_media_read.rs.
//   node test/seed-library.mjs <storage dir> <file>
import { createReadStream } from 'node:fs'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

const [storage, file] = process.argv.slice(2)
const testnet = await createTestnet(1)
const node = await createNode({ storage, bootstrap: testnet.bootstrap })
await node.publish({ id: 'imdb:tt0000001', title: 'Demo Film.mp4' }, createReadStream(file))
await node.close()
await testnet.destroy()
