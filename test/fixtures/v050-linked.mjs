// Writes LINKED_LOG and V050_STORES in test/linked-device-own-log.test.js: two stores from a real v0.5.0 engine.
//   node test/fixtures/v050-linked.mjs <v0.5.0 checkout with its locked modules>     (needs GNU tar)
// `creator` founded the channel of the test phrase and published one item. `linked` typed the same words in v0.5.0
// ("join"), was admitted, and published one item with its own log. Nothing here is a real account.
// The test holds the stores itself: the `proof` CI job runs it on main, where a new fixture file does not exist.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { brotliCompressSync } from 'node:zlib'

const TREE = resolve(process.argv[2])
const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const { createNode } = await import(pathToFileURL(join(TREE, 'src/index.js')).href)
const createTestnet = createRequire(join(TREE, 'package.json'))('hyperdht/testnet.js')

const root = mkdtempSync(join(tmpdir(), 'v050-linked-'))
const net = await createTestnet(3)
const on = { bootstrap: net.bootstrap, lan: false }
async function until(what, fn) {
  for (const end = Date.now() + 60_000; Date.now() < end;) {
    if (await fn()) return
    await new Promise((done) => setTimeout(done, 250))
  }
  throw new Error(`timed out: ${what}`)
}
const publish = (node, id) =>
  node.publish({ id, title: `Film ${id}` }, Readable.from([Buffer.alloc(64, 7)]))

const creator = await createNode({ storage: join(root, 'creator'), mnemonic: PHRASE, ...on })
const linked = await createNode({
  storage: join(root, 'linked'),
  mnemonic: PHRASE,
  join: true,
  ...on
})
// v0.5.0 sends no claim when it opens; its apps made this call right after the words were typed.
await until('the linked device sees the channel', () =>
  linked.channel.view.get(Buffer.from('meta/owner'))
)
const claim = linked.claimWithMnemonic(PHRASE, { alias: 'Linked' })
claim.catch((err) => console.error('claim:', err.message))
await until('the linked device is admitted', () => linked.channel.writable)
await claim
await publish(creator, 'imdb:tt0910001')
await publish(linked, 'imdb:tt0910002')
await until('both devices hold both items', async () => {
  for (const node of [creator, linked])
    for (const id of ['imdb:tt0910001', 'imdb:tt0910002'])
      if ((await node.search(id)).length === 0) return false
  return true
})
const linkedLog = linked.status().writer
await linked.close()
await creator.close()
await net.destroy()

// CORESTORE holds the inode and device of the machine that wrote it; without it the store opens as this machine's own.
// RocksDB makes the other left-out files again.
const leftOut = ['CORESTORE', 'LOG*', 'LOCK', 'OPTIONS-*', 'SESSION_ID', 'IDENTITY']
const tar = execFileSync(
  'tar',
  [
    ...leftOut.map((name) => `--exclude=${name}`),
    '--owner=0',
    '--group=0',
    '--mtime=@0',
    '--sort=name',
    '-cf',
    '-',
    '-C',
    root,
    'creator',
    'linked'
  ],
  { maxBuffer: 1 << 24 }
)
rmSync(root, { recursive: true, force: true })

const test = new URL('../linked-device-own-log.test.js', import.meta.url)
let text = readFileSync(test, 'utf8')
for (const [name, value] of Object.entries({
  LINKED_LOG: linkedLog,
  V050_STORES: brotliCompressSync(tar).toString('base64')
}))
  text = text.replace(new RegExp(`(const ${name} =\\s+')[^']*`), (_, start) => start + value)
writeFileSync(test, text)
process.exit(0)
