// A phone that saves media keeps the downloaded file in `<storage>/staging` after the import copies it into a core.
// Only two kinds of staged file may be deleted: a copy of an item the library holds whole, and the file of an item
// that left the library. Every other staged file is the only copy of its item.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createMirrorHost } from '../src/mirror.js'
import { createNodeMethods } from '../worklet/node-methods.js'

const KB64 = 64 * 1024

test(
  'staged files go only when they are copies or their item left the library',
  { timeout: 120_000 },
  async (t) => {
    const storage = mkdtempSync(join(tmpdir(), 'pt-staged-copies-'))
    const staging = join(storage, 'staging')
    mkdirSync(staging)
    const testnet = await createTestnet(3)
    const node = await createNode({ storage, bootstrap: testnet.bootstrap })
    const hosts = []
    t.after(async () => {
      for (const h of hosts) await h.close().catch(() => {})
      await node.close()
      await testnet.destroy()
      rmSync(storage, { recursive: true, force: true })
    })
    const host = async () => {
      const h = await createMirrorHost({ node, storage, acquirer: null, pollIntervalMs: 0 })
      hosts.push(h)
      return h
    }

    const file = (name) => join(staging, name)
    for (const name of ['whole.mp4', 'changed.mp4', 'gone.mp4', 'app-removed.mp4']) {
      writeFileSync(file(name), randomBytes(KB64))
    }
    let mirror = await host()
    // The host imports the staged files when it starts.
    const ledgerFile = join(storage, 'mirror-watch.json')
    const ledger = JSON.parse(readFileSync(ledgerFile, 'utf8'))
    assert.equal(Object.keys(ledger).length, 4, 'the four staged files are imported')
    const wholeId = ledger['staging:whole.mp4'].id

    // The app removes an item: its staged file goes with it, as on a relay.
    const appRemoved = ledger['staging:app-removed.mp4']
    const methods = createNodeMethods({
      current: async () => node,
      update: () => {},
      getPeerApi: () => ({ state: { mirror } })
    })
    const appEntry = (await node.search(appRemoved.id)).find((e) => e.sha256 === appRemoved.sha256)
    await methods.remove({ key: appEntry.key })
    assert.equal(
      existsSync(file('app-removed.mp4')),
      false,
      'the app removal deletes the staged file'
    )

    // An item that left the library another way: its ledger row names a digest no entry has.
    const edited = JSON.parse(readFileSync(ledgerFile, 'utf8'))
    edited['staging:gone.mp4'].sha256 = '0'.repeat(64)
    writeFileSync(ledgerFile, JSON.stringify(edited))
    await mirror.close()
    hosts.length = 0
    mirror = await host()

    appendFileSync(file('changed.mp4'), randomBytes(1024))
    writeFileSync(file('new.mp4'), randomBytes(32 * 1024))

    const before = await mirror.stagedCopies()
    assert.equal(before.files, 4)
    assert.deepEqual([before.copyFiles, before.copyBytes], [1, KB64], 'only whole.mp4 is a copy')
    assert.deepEqual([before.removedFiles, before.removedBytes], [1, KB64], 'only gone.mp4 left')
    assert.equal(existsSync(file('whole.mp4')), true, 'a count deletes nothing')

    const copies = await mirror.stagedCopies({ drop: true })
    assert.deepEqual([copies.droppedFiles, copies.droppedBytes], [1, KB64])
    assert.equal(
      existsSync(file('whole.mp4')),
      false,
      'the copy of a whole library item is deleted'
    )
    assert.equal(
      existsSync(file('gone.mp4')),
      true,
      'deleting copies keeps the files of removed items'
    )

    const removed = await mirror.stagedCopies({ dropRemoved: true })
    assert.deepEqual([removed.droppedFiles, removed.droppedBytes], [1, KB64])
    assert.equal(existsSync(file('gone.mp4')), false, 'the file of a removed item is deleted')
    for (const name of ['changed.mp4', 'new.mp4']) {
      assert.equal(existsSync(file(name)), true, `${name} is the only copy and stays`)
    }

    const entries = await node.search(null)
    assert.ok(
      entries.some((e) => e.id === wholeId && e.local),
      'the library still holds the item'
    )
    const again = await mirror.run('watch-dir', {})
    assert.equal(
      again.items.some((i) => i.file === 'whole.mp4' || i.file === 'gone.mp4'),
      false,
      'no deleted file is imported again'
    )
  }
)
