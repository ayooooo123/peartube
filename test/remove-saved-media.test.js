// Remove all saved media frees this device only. A file it frees must not take an unticked entry's only copy with it,
// must stop being advertised so a play finds the peers that hold it, and must not come back as this device's own
// from a few replayed blocks after a restart.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import b4a from 'b4a'
import hypercoreCrypto from 'hypercore-crypto'
import { createNode } from '../src/index.js'

const FILM_BYTES = 3 * 512 * 1024
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

function link(a, b) {
  const s1 = a.store.replicate(true)
  const s2 = b.store.replicate(false)
  s1.pipe(s2).pipe(s1)
  return () => {
    s1.destroy()
    s2.destroy()
  }
}

// Each row starts the same way: this device published a film (and, for the shared rows, a second entry that plays
// from the same file), and a peer holds a whole copy.
const ROWS = [
  {
    name: 'shared file, one entry ticked',
    alias: true,
    include: ['film'],
    expect: {
      onlyCopy: ['Alias'],
      shared: [{ title: 'Film', sharedWith: ['Alias'] }],
      local: { film: true, alias: true },
      advertised: true
    }
  },
  {
    name: 'shared file, both entries ticked',
    alias: true,
    include: ['film', 'alias'],
    expect: {
      onlyCopy: [],
      shared: [],
      local: { film: false, alias: false },
      advertised: false
    }
  },
  {
    name: 'removed, then a partial replay, then a restart',
    include: ['film'],
    replayBlocks: 2,
    restart: true,
    expect: { onlyCopy: [], shared: [], local: { film: false }, advertised: false }
  },
  {
    name: 'removed, then played again from a peer',
    include: ['film'],
    expect: { onlyCopy: [], shared: [], local: { film: false }, advertised: false }
  },
  {
    name: 'owned only copy, not ticked',
    include: [],
    expect: { onlyCopy: ['Film'], shared: [], local: { film: true }, advertised: true }
  }
]

for (const row of ROWS) {
  test(`Remove all saved media: ${row.name}`, async (t) => {
    const dirA = mkdtempSync(join(tmpdir(), 'peartube-remove-saved-a-'))
    const dirB = mkdtempSync(join(tmpdir(), 'peartube-remove-saved-b-'))
    let a = await createNode({ storage: dirA, bootstrap: [], worklet: true })
    const b = await createNode({ storage: dirB, bootstrap: [], worklet: true })
    let unlink = () => {}
    t.after(async () => {
      unlink()
      await a?.close()
      await b.close()
      rmSync(dirA, { recursive: true, force: true })
      rmSync(dirB, { recursive: true, force: true })
    })

    const bytes = randomBytes(FILM_BYTES)
    const film = await a.publish({ id: 'imdb:tt7700021', title: 'Film' }, Readable.from([bytes]))
    const keys = { film: film.key }
    if (row.alias) {
      const alias = await a.publishChannel({
        type: 'announce',
        id: 'imdb:tt7700022',
        title: 'Alias',
        size: film.size,
        sha256: film.sha256,
        blobs: film.blobs,
        blob: film.blob
      })
      keys.alias = alias.key
    }
    const topic = hypercoreCrypto.discoveryKey(b4a.from(film.blobs, 'hex'))
    const advertised = (node) => Boolean(node.swarm.status(topic)?.isServer)
    assert.ok(advertised(a), 'the published file is advertised')

    // The peer's whole copy.
    unlink = link(a, b)
    const peerCore = b.store.get({ key: b4a.from(film.blobs, 'hex') })
    await peerCore.ready()
    await peerCore.download({ start: 0, end: film.blob.blockOffset + film.blob.blockLength }).done()
    unlink()
    unlink = () => {}

    assert.equal(typeof a.removeSavedMedia, 'function', 'the node offers Remove all saved media')
    const res = await a.removeSavedMedia({ include: row.include.map((k) => keys[k]) })
    assert.deepEqual(
      res.onlyCopy.map((r) => r.title).sort(),
      row.expect.onlyCopy,
      'kept as the only copy'
    )

    if (row.replayBlocks) {
      unlink = link(a, b)
      const core = a.store.get({ key: b4a.from(film.blobs, 'hex') })
      await core.ready()
      await core.download({ start: 0, end: row.replayBlocks }).done()
      assert.equal(core.contiguousLength, row.replayBlocks, 'the replay fetched the first blocks')
      await core.close()
      unlink()
      unlink = () => {}
    }
    if (row.restart) {
      await a.close()
      a = null
      a = await createNode({ storage: dirA, bootstrap: [], worklet: true })
    }

    const rows = await a.search(null)
    for (const [name, local] of Object.entries(row.expect.local)) {
      const listed = rows.find((r) => r.key === keys[name])
      assert.ok(listed, `${name} is still listed`)
      assert.equal(
        listed.local,
        local,
        `${name} ${local ? 'stays saved' : 'is no longer saved'} here`
      )
    }
    assert.equal(advertised(a), row.expect.advertised, 'advertised as held here')

    if (row.restart) {
      // The replayed blocks are cache: Clear Cache frees them.
      await a.clearCache(null)
      const core = a.store.get({ key: b4a.from(film.blobs, 'hex'), active: false })
      await core.ready()
      assert.equal(core.contiguousLength, 0, 'Clear Cache freed the replayed blocks')
      await core.close()
    } else {
      // It plays, from this device or from the peer.
      unlink = link(a, b)
      const listed = (await a.search(null)).find((r) => r.key === keys.film)
      const played = Buffer.from(await (await fetch(listed.streamUrl)).arrayBuffer())
      assert.equal(sha256(played), sha256(bytes), 'the film plays whole')
      if (!row.expect.local.film) {
        assert.equal(advertised(a), false, 'a replay does not advertise it again')
        const again = (await a.search(null)).find((r) => r.key === keys.film)
        assert.equal(again.local, false, 'a replay does not save it again')
      }
    }

    // The UI asks again about a ticked entry whose file another entry still plays from.
    assert.ok(Array.isArray(res.shared), 'the shared list is returned')
    assert.deepEqual(
      res.shared.map((r) => ({ title: r.title, sharedWith: r.sharedWith })),
      row.expect.shared,
      'kept because another entry plays from the file'
    )
  })
}
