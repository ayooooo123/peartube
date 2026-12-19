// A device whose vault is another channel's can still claim a channel whose owner record names that vault's owner
// key. The write reads that record first, with no timeout. A lock or a seed switch during the read zeroized the vault's
// secret keys, and the resumed write signed its claim with the cleared key, as the public key still matched.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import b4a from 'b4a'
import { createNode } from '../src/index.js'
import { deriveIdentity, mnemonicToMasterSeed } from '../src/mnemonic.js'

const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const { ownerPublicKey } = deriveIdentity(PHRASE)
const OTHER_SEED = b4a.toString(
  mnemonicToMasterSeed(
    'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
  ),
  'hex'
)

const dirs = []
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-claim-vault-change-'))
  dirs.push(dir)
  return dir
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

const settle = (write, ms) =>
  Promise.race([
    write.then(
      () => 'landed',
      (err) => err
    ),
    new Promise((resolve) => setTimeout(resolve, ms, 'still waiting'))
  ])

// The owner record arrives from a peer when the test lets it; it names this vault's owner key.
const require = createRequire(import.meta.url)
const Hyperbee = createRequire(require.resolve('autobee'))('hyperbee2')
function heldOwnerRecord(t) {
  const get = Hyperbee.prototype.get
  let entered
  const reading = new Promise((resolve) => (entered = resolve))
  let release
  const released = new Promise((resolve) => (release = resolve))
  t.mock.method(Hyperbee.prototype, 'get', function (key, opts) {
    if (!b4a.isBuffer(key) || b4a.toString(key) !== 'meta/owner') return get.call(this, key, opts)
    entered()
    return released.then(() => ({ key, value: b4a.from(ownerPublicKey) }))
  })
  return { reading, release }
}

async function writeDuringOwnerRead(t, change) {
  const other = await createNode({ storage: tmp(), bootstrap: [] })
  const channel = other.status().channel
  await other.close()
  const node = await createNode({
    storage: tmp(),
    tracker: channel,
    mnemonic: PHRASE,
    join: true,
    bootstrap: []
  })
  t.after(() => node.close())
  const creds = { passphrase: 'claim-vault-change' }
  await node.setupVault({ kind: 'passphrase', ...creds, iterations: 10_000, label: 'Phone' })
  const op = await node.put(
    { id: 'yt:vaultchange1:s01e01', title: 'Vault change' },
    Readable.from([Buffer.alloc(1000, 3)])
  )
  const owner = heldOwnerRecord(t)
  const write = node.append(op)
  await owner.reading
  await change(node)
  owner.release()
  return settle(write, 3_000)
}

test('a lock during the owner read ends the write instead of claiming with a cleared key', async (t) => {
  const outcome = await writeDuringOwnerRead(t, (node) => node.lockVault())
  assert.match(String(outcome?.message ?? outcome), /Vault is locked/)
})

test('a seed switch during the owner read ends the write instead of claiming with a cleared key', async (t) => {
  const outcome = await writeDuringOwnerRead(t, (node) => node.claimWithSeed(OTHER_SEED))
  assert.match(String(outcome?.message ?? outcome), /Vault changed during the write/)
})
