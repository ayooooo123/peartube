// Remove all saved media frees this device only. A file it frees must not take an unticked entry's only copy with it,
// must stop being advertised so a play finds the peers that hold it, and must not come back as this device's own
// from a few replayed blocks after a restart.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs, { mkdtempSync, rmSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import b4a from 'b4a'
import hypercoreCrypto from 'hypercore-crypto'
import Hypercore from 'hypercore'
import Hyperblobs from 'hyperblobs'
import { createNode } from '../src/index.js'
import { decodeOp, formatWatchUri } from '../src/protocol.js'
import { mnemonicToMasterSeed } from '../src/mnemonic.js'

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

test('Remove all saved media: each channel repost must consent even with one global result', async (t) => {
  const { a, b, film, bytes, links } = await twoNodes(t)
  const repost = await b.publishChannel({ ...aliasOf(film), id: film.id, title: 'Repost' })
  const channel = b.status().channel
  links.push(link(a, b))
  await a.addSource({ key: channel, kind: 'channel' })
  const other = `channel:${channel}/${repost.key}`
  assert.ok(
    await until(
      async () => (await a.search(null, { source: channel })).some((r) => r.key === other),
      10_000
    ),
    'the repost can be selected in its channel'
  )
  links.pop()()
  const list = await a.search(null)
  assert.equal(list.length, 1, 'one global result')
  const winner = list[0].key
  const hidden = winner === other ? film.key : other
  assert.equal(typeof a.removeSavedMedia, 'function', 'the node offers Remove all saved media')
  const kept = await a.removeSavedMedia({ include: [winner] })
  assert.deepEqual(
    kept.onlyCopy.map((r) => r.key),
    [hidden],
    'the unticked repost keeps the file'
  )
  const [row] = await a.search(null, { source: hidden === other ? channel : a.status().channel })
  assert.equal(row.key, hidden)
  const played = await fetch(row.streamUrl, { signal: AbortSignal.timeout(5_000) })
  assert.equal(
    sha256(Buffer.from(await played.arrayBuffer())),
    sha256(bytes),
    'the repost plays offline'
  )
  await a.removeSavedMedia({ include: [winner, hidden] })
  assert.equal(await heldHere(a, film), false, 'both keys consented')
})

async function until(fn, ms) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) return v
    await new Promise((r) => setTimeout(r, 100))
  }
}

test('Remove all saved media: legacy slot consent is per range, including overlapping cuts', async (t) => {
  const { a, b, links } = await twoNodes(t, {}, { announceCache: true })
  const slot = a.store.get({ name: 'blobs' })
  await slot.ready()
  t.after(() => slot.close())
  const first = randomBytes(3 * 65536)
  const second = randomBytes(2 * 524288)
  const variable = await new Hyperblobs(slot, { blockSize: 65536 }).put(first)
  const uniform = await new Hyperblobs(slot, { blockSize: 524288 }).put(second)
  const add = (id, title, bytes, blob) =>
    a.publishChannel({
      type: 'announce',
      id,
      title,
      size: bytes.length,
      sha256: sha256(bytes),
      blobs: slot.key.toString('hex'),
      blob
    })
  const film = await add('imdb:tt0088763', 'Legacy', first, variable)
  const alias = await add('imdb:tt0088764', 'Cut', first.subarray(65536), {
    blockOffset: 1,
    blockLength: 2,
    byteOffset: 65536,
    byteLength: 2 * 65536
  })
  const other = await add('imdb:tt0133093', 'Other', second, uniform)
  const topic = hypercoreCrypto.discoveryKey(slot.key)
  const copy = b.store.get({ key: slot.key })
  await copy.ready()
  links.push(link(a, b))
  await copy.download({ start: 0, end: 3 }).done()
  links.pop()()
  assert.equal(await copy.count(0, 3), 3)
  assert.equal(typeof a.removeSavedMedia, 'function', 'the node offers Remove all saved media')
  const kept = await a.removeSavedMedia({ include: [film.key] })
  assert.deepEqual(
    kept.shared.find((row) => row.key === film.key)?.sharedWith,
    ['Cut'],
    'overlapping unticked cut is reported'
  )
  assert.equal(await slot.count(0, slot.length), 5)
  const one = await a.removeSavedMedia({ include: [film.key, alias.key] })
  assert.equal(one.clearedBytes, first.length)
  assert.equal(await slot.count(0, 3), 0)
  assert.equal(
    a.seedableCores().some(({ key }) => key === film.blobs),
    false,
    'a partial slot is not offered to relays'
  )
  const row = (await a.search(null)).find((x) => x.key === other.key)
  const response = await fetch(row.streamUrl, { signal: AbortSignal.timeout(5000) })
  assert.equal(
    sha256(Buffer.from(await response.arrayBuffer())),
    sha256(second),
    'unticked film plays offline'
  )
  await a.pin(film.key, true)
  assert.equal(
    (await a.pins()).find((p) => p.key === film.key).localBytes,
    0,
    'offline pin is only intent'
  )
  assert.ok(
    await until(() => a.swarm.status(topic)?.isClient, 2000),
    'pin looks up the missing span'
  )
  assert.equal(advertisedOn(a, topic), false, 'retained B cannot advertise missing A')
  links.push(link(a, b))
  assert.ok(await until(async () => (await slot.count(0, 3)) === 3, 8000), 'pin alone restores A')
  links.pop()()
  const restored = await fetch(film.streamUrl, { signal: AbortSignal.timeout(5000) })
  assert.equal(sha256(Buffer.from(await restored.arrayBuffer())), sha256(first))
  await a.removeSavedMedia({ include: [film.key, alias.key] })
  assert.equal(await slot.count(0, 3), 0)
  assert.equal(await slot.count(3, 5), 2)
  const all = await a.removeSavedMedia({ include: [film.key, alias.key, other.key] })
  assert.equal(all.clearedBytes, second.length)
  assert.equal(await slot.count(0, slot.length), 0)
  assert.equal((await a.search(null)).find((x) => x.key === other.key).local, false)
  assert.equal(
    a.seedableCores().some(({ key }) => key === other.blobs),
    false
  )
  const fresh = await new Hyperblobs(slot, { blockSize: 65536 }).put(first)
  const unsafe = await add('imdb:tt0088765', 'Bad boundary', first, {
    ...fresh,
    byteOffset: fresh.byteOffset + 1
  })
  const refused = await a.removeSavedMedia({ include: [unsafe.key] })
  assert.ok(
    refused.unconfirmed.some((row) => row.key === unsafe.key),
    'unverifiable range is reported'
  )
  assert.equal(await slot.count(fresh.blockOffset, slot.length), 3)
})

async function legacyFilm(node, id, bytes, name = 'blobs') {
  assert.equal(typeof node.removeSavedMedia, 'function', 'the node offers Remove all saved media')
  const core = node.store.get({ name })
  await core.ready()
  try {
    const blob = await new Hyperblobs(core, { blockSize: 65536 }).put(bytes)
    return await node.publishChannel({
      type: 'announce',
      id,
      title: id,
      blobs: core.key.toString('hex'),
      blob,
      size: bytes.length,
      sha256: sha256(bytes)
    })
  } finally {
    await core.close()
  }
}

for (const cut of [true, false]) {
  test(`Legacy cleanup: ${cut ? 'restored cut survives unpin' : 'unrelated pin does not hold a partial replay'}`, async (t) => {
    const { a, b, links } = await twoNodes(t)
    const data = randomBytes(3 * 65536)
    const retained = randomBytes(65536)
    const film = await legacyFilm(a, 'imdb:tt0088763', data)
    const other = await legacyFilm(a, 'imdb:tt0133093', retained)
    const excerpt = await a.publishChannel({
      type: 'announce',
      id: 'imdb:tt7654444',
      title: 'Cut',
      blobs: film.blobs,
      blob: { blockOffset: 1, blockLength: 2, byteOffset: 65536, byteLength: 131072 },
      size: 131072,
      sha256: sha256(data.subarray(65536))
    })
    const slot = await a.blobCore(film.blobs)
    const copy = b.store.get({ key: slot.key })
    await copy.ready()
    links.push(link(a, b))
    await copy.download({ start: 0, end: 3 }).done()
    links.pop()()
    await a.removeSavedMedia({ include: [film.key, excerpt.key] })
    assert.equal(await slot.count(0, 3), 0)
    if (cut) {
      await a.pin(excerpt.key, true)
      links.push(link(a, b))
      assert.ok(await until(async () => (await slot.count(1, 3)) === 2, 8000))
      links.pop()()
      await a.removeSavedMedia({})
      assert.equal(
        await slot.count(1, 3),
        2,
        'Remove without selections protects the fully restored Cut'
      )
      await a.pin(excerpt.key, true)
      await a.pin(excerpt.key, false)
    } else await a.pin(other.key, true)
    for (const mode of ['global', 'entry', 'automatic']) {
      if (!cut) {
        links.push(link(a, b))
        await slot.download({ start: 0, end: 1 }).done()
        links.pop()()
        assert.equal(await slot.count(0, 3), 1)
      }
      if (mode === 'automatic') {
        a.setCacheMaxBytes(1)
        await a.enforceCacheCeiling({ keepHex: 'ff'.repeat(32) })
      } else await a.clearCache(mode === 'entry' ? film.key : null)
      assert.equal(
        await slot.count(0, 3),
        cut ? 2 : 0,
        `${mode} clears only unprotected replay blocks`
      )
      assert.equal(sha256(await slot.get(3, { wait: false })), sha256(retained))
      if (cut)
        for (let i = 1; i < 3; i++)
          assert.equal(
            sha256(await slot.get(i, { wait: false })),
            sha256(data.subarray(i * 65536, (i + 1) * 65536))
          )
    }
  })
}

test('Late slot watch survives unpin and restart until explicitly removed', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-watch-'))
  let node = await createNode({ storage, bootstrap: [], worklet: true })
  const { b, links } = await twoNodes(t)
  t.after(async () => {
    await node.close()
    rmSync(storage, { recursive: true, force: true })
  })
  const bytes = randomBytes(3 * 65536)
  const film = await legacyFilm(node, 'imdb:tt0088763', bytes)
  let core = await node.blobCore(film.blobs)
  const copy = b.store.get({ key: core.key })
  await copy.ready()
  links.push(link(node, b))
  await copy.download({ start: 0, end: 3 }).done()
  links.pop()()
  await node.removeSavedMedia({ include: [film.key] })
  assert.equal(await core.count(0, 3), 0)
  const uri = formatWatchUri({
    id: 'imdb:tt7654444',
    title: 'Cut',
    blobs: film.blobs,
    sha256: sha256(bytes.subarray(65536)),
    blob: { blockOffset: 1, blockLength: 2, byteOffset: 65536, byteLength: 131072 }
  })
  const opened = await node.openUri(uri)
  await node.pin(opened.entry.key, true)
  await node.removeSavedMedia({})
  links.push(link(node, b))
  await core.download({ start: 0, end: 1 }).done()
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(await core.count(1, 3), 0, 'a canceled preview must not fetch Cut on reconnect')
  await node.clearCache(film.key)
  await node.pin(opened.entry.key, true)
  assert.ok(await until(async () => (await core.count(1, 3)) === 2, 8000))
  links.pop()()
  assert.equal(await core.count(0, 1), 0)
  await node.removeSavedMedia({})
  assert.equal(await core.count(1, 3), 2, 'the late watch did not inherit Film consent')
  await node.close()
  node = await createNode({ storage, bootstrap: [], worklet: true })
  core = await node.blobCore(film.blobs)
  await node.clearCache(null)
  for (let i = 1; i < 3; i++)
    assert.equal(
      sha256(await core.get(i, { wait: false })),
      sha256(bytes.subarray(i * 65536, (i + 1) * 65536))
    )
  const reopened = await node.openUri(uri)
  await node.removeSavedMedia({ include: [film.key, reopened.entry.key] })
  assert.equal(await core.count(0, 3), 0, 'fresh consent for all references removes the Cut')
})

for (const action of ['skipped', 'failed', 'new']) {
  test(`Late slot ${action} post only protects a landed reference`, async (t) => {
    const storage = mkdtempSync(join(tmpdir(), 'pt-repost-'))
    let node = await createNode({ storage, bootstrap: [], worklet: true })
    const { b, links } = await twoNodes(t)
    t.after(async () => {
      await node.close()
      rmSync(storage, { recursive: true, force: true })
    })
    const data = randomBytes(3 * 65536)
    const film = await legacyFilm(node, 'imdb:tt0088763', data)
    let core = await node.blobCore(film.blobs)
    const copy = b.store.get({ key: core.key })
    await copy.ready()
    links.push(link(node, b))
    await copy.download({ start: 0, end: 3 }).done()
    await node.removeSavedMedia({ include: [film.key] })
    await core.download({ start: 1, end: 2 }).done()
    links.pop()()
    const op = {
      type: 'announce',
      id: film.id,
      title: film.id,
      blobs: film.blobs,
      blob: film.blob,
      size: data.length,
      sha256: sha256(data)
    }
    const before = node.channel.local.length
    if (action === 'failed') {
      const append = node.channel.append
      node.channel.append = async () => {
        throw new Error('write refused')
      }
      try {
        await assert.rejects(node.publishChannel({ ...op, id: 'imdb:tt7654444' }), /write refused/)
      } finally {
        node.channel.append = append
      }
    } else await node.publishChannel(action === 'new' ? { ...op, id: 'imdb:tt7654444' } : op)
    assert.equal(node.channel.local.length, before + Number(action === 'new'))
    assert.deepEqual(await core.get(1, { wait: false }), data.subarray(65536, 131072))
    await node.close()
    node = await createNode({ storage, bootstrap: [], worklet: true })
    core = await node.blobCore(film.blobs)
    await node.clearCache(null)
    assert.equal(
      await core.count(0, 3),
      Number(action === 'new'),
      'only a landed new reference protects a replay'
    )
    if (action === 'new')
      assert.deepEqual(await core.get(1, { wait: false }), data.subarray(65536, 131072))
  })
}

test('Late slot entry clear cancels a registering warm but not its neighbor', async (t) => {
  const { a, b, links } = await twoNodes(t)
  const data = randomBytes(3 * 65536),
    other = randomBytes(2 * 65536)
  const film = await legacyFilm(a, 'imdb:tt0088763', data)
  const cut = await legacyFilm(a, 'imdb:tt0133093', other)
  const core = await a.blobCore(film.blobs)
  const copy = b.store.get({ key: core.key })
  await copy.ready()
  links.push(link(a, b))
  await copy.download({ start: 0, end: 5 }).done()
  await a.removeSavedMedia({ include: [film.key, cut.key] })
  await core.download({ start: 1, end: 2 }).done()
  links.pop()()
  assert.equal(await core.count(0, 5), 1)
  await a.warm(cut)
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers()
  const has = core.has
  core.has = async function (...args) {
    core.has = has
    entered.resolve()
    await resume.promise
    return has.apply(this, args)
  }
  const warming = a.warm(film)
  await entered.promise
  const clearing = a.clearCache(film.key)
  await new Promise((resolve) => setImmediate(resolve))
  resume.resolve()
  await Promise.all([warming, clearing])
  assert.equal(await core.count(0, 5), 0)
  links.push(link(a, b))
  assert.ok(
    await until(async () => (await core.count(3, 5)) === 2, 5000),
    'the neighboring preview continues'
  )
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(await core.count(0, 3), 0, 'cleared Film must not reappear on reconnect')
  await a.warm(film)
  assert.ok(
    await until(async () => (await core.count(0, 3)) === 3, 5000),
    'an intentional preview can warm again'
  )
  links.pop()()
  const blocks = []
  for (let i = 0; i < 5; i++) blocks.push(await core.get(i, { wait: false }))
  assert.deepEqual(Buffer.concat(blocks), Buffer.concat([data, other]))
})

test('Late slot removal ends only the selected reader before deleting its blocks', async (t) => {
  const { a } = await twoNodes(t)
  const film = await legacyFilm(a, 'imdb:tt0088763', randomBytes(3 * 65536))
  const bytes = randomBytes(2 * 65536)
  const other = await legacyFilm(a, 'imdb:tt0133093', bytes)
  const { blobSpecEncoding, createMediaSessionManager } = await import('../src/media-session.js')
  const media = createMediaSessionManager({
    getStore: () => a.store.session(),
    resolveBlob: a.resolveBlob
  })
  a.registerMediaSessions(media)
  t.after(() => media.abortAll())
  const open = async (entry) =>
    media.open({
      kind: 'p2p',
      key: entry.key,
      blobs: entry.blobs,
      blobSpec: (await import('compact-encoding')).default.encode(blobSpecEncoding, entry.blob),
      purpose: 'play'
    })
  const removed = await open(film),
    retained = await open(other)
  const read = async ({ handle }, offset) => {
    const chunks = []
    await media.readStream({ handle, offset, length: 65536 }, async (chunk) => {
      chunks.push(chunk)
    })
    return Buffer.concat(chunks)
  }
  assert.equal((await read(removed, 0)).length, 65536)
  const first = await read(retained, 0)
  await a.removeSavedMedia({ include: [film.key] })
  assert.equal(await (await a.blobCore(film.blobs)).count(0, 3), 0)
  const stopped = await settle(read(removed, 65536), 1000)
  assert.match(
    stopped?.message || String(stopped),
    /unknown media handle/i,
    'the removed reader must settle offline'
  )
  const last = await read(retained, 65536)
  assert.deepEqual(Buffer.concat([first, last]), bytes)
})

// Download writes what a read emits and saves it once the read ends without an error.
test('Late slot removal fails a download already in progress instead of ending it early', async (t) => {
  const { a } = await twoNodes(t)
  const film = await legacyFilm(a, 'imdb:tt0088763', randomBytes(3 * 65536))
  const { blobSpecEncoding, createMediaSessionManager } = await import('../src/media-session.js')
  const media = createMediaSessionManager({
    getStore: () => a.store.session(),
    resolveBlob: a.resolveBlob
  })
  a.registerMediaSessions(media)
  t.after(() => media.abortAll())
  const { handle } = await media.open({
    kind: 'p2p',
    key: film.key,
    blobs: film.blobs,
    blobSpec: (await import('compact-encoding')).default.encode(blobSpecEncoding, film.blob),
    purpose: 'download'
  })
  const writing = Promise.withResolvers(),
    written = Promise.withResolvers()
  let bytes = 0
  const download = media.readStream({ handle, offset: 0, length: 3 * 65536 }, async (chunk) => {
    bytes += chunk.byteLength
    writing.resolve()
    await written.promise
  })
  await writing.promise
  const removing = a.removeSavedMedia({ include: [film.key] })
  await new Promise((resolve) => setTimeout(resolve, 100))
  written.resolve()
  const ended = await settle(download, 5_000)
  await removing
  assert.ok(bytes < 3 * 65536, `the download was cut short (${bytes} bytes)`)
  assert.equal(
    ended?.code,
    'MEDIA_INTERRUPTED',
    `the download ended as: ${ended?.message ?? ended}`
  )
})

test('Late slot clear leaves unrelated pinned playback readable', async (t) => {
  const { a, b, links } = await twoNodes(t)
  const film = await legacyFilm(a, 'imdb:tt0088763', randomBytes(3 * 65536))
  const bytes = randomBytes(2 * 65536)
  const other = await legacyFilm(a, 'imdb:tt0133093', bytes)
  const core = await a.blobCore(film.blobs)
  const copy = b.store.get({ key: core.key })
  await copy.ready()
  links.push(link(a, b))
  await copy.download({ start: 0, end: 1 }).done()
  await a.removeSavedMedia({ include: [film.key] })
  await core.download({ start: 0, end: 1 }).done()
  links.pop()()
  await a.pin(other.key, true)
  const { blobSpecEncoding, createMediaSessionManager } = await import('../src/media-session.js')
  const media = createMediaSessionManager({
    getStore: () => a.store.session(),
    resolveBlob: a.resolveBlob
  })
  a.registerMediaSessions(media)
  t.after(() => media.abortAll())
  const { handle } = await media.open({
    kind: 'p2p',
    key: other.key,
    blobs: other.blobs,
    blobSpec: (await import('compact-encoding')).default.encode(blobSpecEncoding, other.blob),
    purpose: 'play'
  })
  const got = []
  const read = (offset) =>
    media.readStream({ handle, offset, length: 65536 }, async (chunk) => {
      got.push(chunk)
    })
  await read(0)
  await a.clearCache(film.key)
  assert.equal(await core.count(0, 3), 0)
  links.push(link(a, b))
  await core.download({ start: 0, end: 1 }).done()
  links.pop()()
  await a.clearCache(null)
  assert.equal(await core.count(0, 3), 0)
  await read(65536)
  assert.equal(
    sha256(Buffer.concat(got)),
    sha256(bytes),
    'same reader plays exact bytes across the clear'
  )
})

test('Legacy recovery: partial replay obeys entry, global and automatic cleanup after restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-replay-'))
  let node = await createNode({ storage: dir, bootstrap: [], worklet: true })
  const { b, links } = await twoNodes(t)
  t.after(async () => {
    await node.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const kept = randomBytes(65536)
  const data = randomBytes(3 * 65536)
  const film = await legacyFilm(node, 'imdb:tt0088763', data)
  const other = await legacyFilm(node, 'imdb:tt0133093', kept)
  const key = b4a.from(film.blobs, 'hex')
  const copy = b.store.get({ key })
  await copy.ready()
  let core = await node.blobCore(film.blobs)
  links.push(link(node, b))
  await copy.download({ start: 0, end: 3 }).done()
  await node.removeSavedMedia({ include: [film.key] })
  await core.download({ start: 1, end: 2 }).done()
  assert.equal(await core.count(0, 3), 1)
  links.pop()()
  await node.close()
  node = await createNode({ storage: dir, bootstrap: [], worklet: true })
  core = await node.blobCore(film.blobs)
  await node.clearCache(other.key)
  assert.equal(await core.count(0, 3), 1)
  const check = async (cache) => {
    const { blobBytes, cachedBytes } = node.status()
    const { summary } = await node.storageBreakdown()
    assert.deepEqual(
      [blobBytes, cachedBytes],
      [65536, cache],
      'status splits saved and replayed bytes'
    )
    assert.deepEqual(
      [summary.ownedBytes, summary.cachedCatalogBytes],
      [65536, cache],
      'storage agrees with eviction'
    )
  }
  await t.test('partial replay accounting before clear', () => check(65536))
  await node.clearCache(null)
  assert.equal(await core.count(0, 3), 0, 'clear after restart frees only the partial replay')
  await t.test('partial replay accounting after clear', () => check(0))
  for (const entry of [true, false]) {
    links.push(link(node, b))
    await core.download({ start: 0, end: 1 }).done()
    links.pop()()
    assert.equal(await core.count(0, 3), 1)
    if (entry) await node.clearCache(film.key)
    else {
      node.setCacheMaxBytes(1)
      await node.enforceCacheCeiling({ keepHex: 'ff'.repeat(32) })
    }
    assert.equal(await core.count(0, 3), 0, 'entry clear and automatic eviction reclaim a replay')
    assert.equal(sha256(await core.get(3, { wait: false })), sha256(kept))
  }
  links.push(link(node, b))
  await core.download({ start: 0, end: 1 }).done()
  links.pop()()
  await node.publishChannel({
    type: 'announce',
    id: 'imdb:tt7654444',
    title: 'Retained excerpt',
    blobs: film.blobs,
    blob: { blockOffset: 0, blockLength: 1, byteOffset: 0, byteLength: 65536 },
    size: 65536,
    sha256: sha256(await core.get(0, { wait: false }))
  })
  await node.clearCache(null)
  assert.equal(await core.count(0, 1), 1, 'a later overlapping cut never inherited release consent')
  links.push(link(node, b))
  await core.download({ start: 1, end: 2 }).done()
  links.pop()()
  await node.clearCache(null)
  assert.equal(await core.count(1, 3), 0, 'the remaining released portion is still cache')
  assert.equal(sha256(await core.get(0, { wait: false })), sha256(data.subarray(0, 65536)))
})

test('Legacy recovery: a stopped offline pin cannot swallow its replacement', async (t) => {
  const { a, b, links } = await twoNodes(t)
  const bytes = randomBytes(3 * 65536)
  const film = await legacyFilm(a, 'imdb:tt0088763', bytes)
  const slot = await a.blobCore(film.blobs)
  const copy = b.store.get({ key: slot.key })
  await copy.ready()
  links.push(link(a, b))
  await copy.download({ start: 0, end: 3 }).done()
  links.pop()()
  await a.removeSavedMedia({ include: [film.key] })
  assert.ok(await until(() => !slot.peers.length, 3000))
  const on = slot.on
  let waiting = false,
    downloads = 0
  slot.on = function (name, cb) {
    if (name === 'peer-add') waiting = true
    return on.call(this, name, cb)
  }
  const download = slot.download
  slot.download = function (...args) {
    downloads++
    return download.apply(this, args)
  }
  t.after(() => {
    slot.on = on
    slot.download = download
  })
  await a.pin(film.key, true)
  assert.ok(await until(() => waiting, 2000), 'the original pin is waiting for its peer')
  await a.removeSavedMedia({})
  await a.pin(film.key, true)
  links.push(link(a, b))
  assert.ok(
    await until(async () => (await slot.count(0, 3)) === 3, 4000),
    'the replacement pin finishes'
  )
  assert.equal(downloads, 1, 'only one generation downloads')
  links.pop()()
  await a.removeSavedMedia({})
  assert.equal(await slot.count(0, 3), 3, 'a fully restored film needs fresh consent')
  const res = await fetch(film.streamUrl, { signal: AbortSignal.timeout(3000) })
  assert.equal(sha256(Buffer.from(await res.arrayBuffer())), sha256(bytes))
})

test('Legacy recovery: migration never advertises a partial slot', async (t) => {
  for (const remove of [false, true]) {
    const storage = mkdtempSync(join(tmpdir(), 'pt-guest-'))
    let node = await createNode({ storage, guest: true, bootstrap: [] })
    t.after(async () => {
      await node.close()
      rmSync(storage, { recursive: true, force: true })
    })
    const a = await legacyFilm(node, 'imdb:tt0088763', randomBytes(3 * 65536))
    await legacyFilm(node, 'imdb:tt0133093', randomBytes(65536))
    if (remove) await node.removeSavedMedia({ include: [a.key] })
    node.ensureVault()
    await node.close()
    node = await createNode({ storage, guest: false, join: false, bootstrap: [] })
    const migrated = await node.migrateLocalLibrary({ cleanupGhosts: true })
    assert.equal(migrated.zeroCopy, 2)
    assert.equal(
      advertisedOn(node, hypercoreCrypto.discoveryKey(b4a.from(a.blobs, 'hex'))),
      !remove,
      'migration offers only the complete slot'
    )
  }
})

test('Legacy recovery: the complete duplicate serves without a lookup and the cleared one needs peers', async (t) => {
  const { a } = await twoNodes(t)
  const bytes = randomBytes(3 * 65536)
  const slot = await legacyFilm(a, 'imdb:tt0088763', bytes)
  const listed = await legacyFilm(a, 'imdb:tt0133093', bytes, 'listed-copy')
  const key = b4a.from(listed.blobs, 'hex')
  const core = a.store.get({ key })
  await core.ready()
  await core.clear(0, 2)
  await a.search(null)
  const topic = hypercoreCrypto.discoveryKey(b4a.from(slot.blobs, 'hex'))
  assert.equal((await a.resolveBlob(key, { blob: listed.blob })).key.toString('hex'), slot.blobs)
  assert.equal(advertisedOn(a, topic), true, 'complete verified duplicate remains available')
  await a.removeSavedMedia({ include: [slot.key] })
  assert.equal((await a.resolveBlob(key, { blob: listed.blob })).key.toString('hex'), listed.blobs)
  assert.equal(advertisedOn(a, topic), false)
  assert.ok(a.swarm.status(topic)?.isClient)
  await core.close()
})

async function twoNodes(t, bOpts = {}, aOpts = {}, size = FILM_BYTES) {
  const dirA = mkdtempSync(join(tmpdir(), 'peartube-remove-saved-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'peartube-remove-saved-b-'))
  const a = await createNode({ storage: dirA, bootstrap: [], worklet: true, ...aOpts })
  const b = await createNode({ storage: dirB, bootstrap: [], worklet: true, ...bOpts })
  const links = []
  t.after(async () => {
    for (const u of links) u()
    await a.close()
    await b.close()
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  })
  const bytes = randomBytes(size)
  const film = await a.publish({ id: 'imdb:tt7700031', title: 'Film' }, Readable.from([bytes]))
  const topic = hypercoreCrypto.discoveryKey(b4a.from(film.blobs, 'hex'))
  return { a, b, bytes, film, topic, links }
}

const settle = (work, ms) =>
  Promise.race([
    work.then(
      (value) => value,
      (err) => err
    ),
    new Promise((resolve) => setTimeout(resolve, ms, 'still waiting'))
  ])

const aliasOf = (film) => ({
  type: 'announce',
  size: film.size,
  sha256: film.sha256,
  blobs: film.blobs,
  blob: film.blob
})

const SEED = b4a.toString(
  mnemonicToMasterSeed(
    'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
  ),
  'hex'
)
const Hyperbee = createRequire(createRequire(import.meta.url).resolve('autobee'))('hyperbee2')

// A device with the seed of a channel whose owner is offline: its writes read the owner record, which no peer
// serves, until the test ends. It holds one file it has not announced yet.
async function offlineOwnerHolder(t) {
  const dirOwner = mkdtempSync(join(tmpdir(), 'peartube-remove-saved-owner-'))
  const dir = mkdtempSync(join(tmpdir(), 'peartube-remove-saved-seed-'))
  const owner = await createNode({ storage: dirOwner, masterSeed: SEED, bootstrap: [] })
  const channel = owner.status().channel
  await owner.close()
  const node = await createNode({
    storage: dir,
    tracker: channel,
    masterSeed: SEED,
    join: true,
    bootstrap: []
  })
  const get = Hyperbee.prototype.get
  let reads = 0
  let serve = null
  const served = new Promise((resolve) => (serve = resolve))
  t.mock.method(Hyperbee.prototype, 'get', function (key, opts) {
    if (!b4a.isBuffer(key) || b4a.toString(key) !== 'meta/owner') return get.call(this, key, opts)
    reads++
    return served.then((error) => {
      if (error) throw error
      return null
    })
  })
  t.after(async () => {
    serve()
    await node.close()
    rmSync(dirOwner, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  })
  assert.equal(typeof node.removeSavedMedia, 'function', 'the node offers Remove all saved media')
  const op = await node.put(
    { id: 'imdb:tt7700061', title: 'Offline owner' },
    Readable.from([randomBytes(FILM_BYTES)])
  )
  return { node, op, reads: () => reads, serve }
}

// Whether this device still holds every block of the file `op` announces.
async function heldHere(node, op) {
  const core = node.store.get({ key: b4a.from(op.blobs, 'hex'), active: false })
  await core.ready()
  const whole = core.length > 0 && core.contiguousLength === core.length
  await core.close()
  return whole
}

const advertisedOn = (node, topic) => Boolean(node.swarm.status(topic)?.isServer)

// A file is freed only on a complete scan of the channel that nothing lands behind. When the scan times out, ends part
// way, or another entry for the file is announced while it runs, the file is kept and comes back as kept, could not
// confirm, and the other entry plays from this device once the remove is done. The scans fail through the channel
// view's read stream; the announce lands while the remove holds the file's gate, so it waits for the remove.
test('Remove concurrent pin retains an owned film', async (t) => {
  const { a, film, bytes } = await twoNodes(t)
  assert.equal(typeof a.removeSavedMedia, 'function', 'the node offers Remove all saved media')
  const view = a.channel.view
  const read = view.createReadStream
  let pin
  view.createReadStream = function (...args) {
    const stream = read.apply(this, args)
    view.createReadStream = read
    return (async function* () {
      try {
        for await (const row of stream) {
          yield row
          pin ??= a.pin(film.key, true)
          await new Promise((resolve) => setImmediate(resolve))
        }
      } finally {
        stream.destroy()
      }
    })()
  }
  await a.removeSavedMedia({ include: [film.key] })
  assert.equal((await pin).pinned, true)
  const core = await a.blobCore(film.blobs)
  assert.equal(
    await core.count(0, core.length),
    core.length,
    'the pin must not lose its only source'
  )
  const got = []
  for (let i = 0; i < core.length; i++) got.push(await core.get(i, { wait: false }))
  assert.equal(sha256(Buffer.concat(got)), sha256(bytes))
})

const UNCONFIRMED = [
  { name: 'the scan times out', scan: 'timeout' },
  { name: 'the scan ends part way', scan: 'partial' },
  { name: 'another entry is announced during the scan', scan: 'announce' }
]
for (const row of UNCONFIRMED) {
  test(`Remove all saved media, scan not confirmed: ${row.name}`, async (t) => {
    const { a, bytes, film } = await twoNodes(t)
    assert.equal(typeof a.removeSavedMedia, 'function', 'the node offers Remove all saved media')
    assert.ok(
      (await a.search(null)).some((r) => r.key === film.key),
      'the film is listed'
    )
    const announce = () =>
      a.publishChannel({
        type: 'announce',
        id: 'imdb:tt7700033',
        title: 'Alias',
        size: film.size,
        sha256: film.sha256,
        blobs: film.blobs,
        blob: film.blob
      })
    const view = a.channel.view
    const read = view.createReadStream
    let scan = null
    let alias = null
    view.createReadStream = function (...args) {
      const stream = read.apply(this, args)
      const at = scan
      if (!at) return stream
      if (at === 'announce') scan = null
      return (async function* () {
        try {
          for await (const node of stream) {
            if (at === 'timeout') break
            yield node
            if (at === 'partial') break
            alias ??= announce()
          }
        } finally {
          stream.destroy()
        }
        if (at !== 'announce')
          throw Object.assign(new Error('timed out'), { code: 'REQUEST_TIMEOUT' })
      })()
    }
    t.after(() => {
      view.createReadStream = read
    })
    scan = row.scan
    if (row.scan !== 'announce') alias = announce()
    const res = await a.removeSavedMedia({ include: [film.key] })
    scan = null
    const aliasEntry = await alias
    const rows = await a.search(null)
    assert.equal(rows.find((r) => r.key === film.key)?.local, true, 'the file is kept')
    const aliasRow = rows.find((r) => r.key === aliasEntry.key)
    assert.ok(aliasRow, 'the other entry is listed')
    const played = await fetch(aliasRow.streamUrl, { signal: AbortSignal.timeout(5_000) })
      .then((r) => r.arrayBuffer())
      .then(
        (buf) => sha256(Buffer.from(buf)),
        () => null
      )
    assert.equal(played, sha256(bytes), 'the other entry plays from this device')
    assert.deepEqual(
      res.unconfirmed?.map((r) => r.title),
      ['Film'],
      'kept: could not confirm'
    )
  })
}

// Announces and Remove all saved media follow one rule (src/node/blobs.js, above withAnnounceGate), the same in the
// Rust engine: one row per way an announce meets a remove. The offline rows hold a seed of a channel whose owner is
// offline, so its write waits for the owner record no peer serves.
const ANNOUNCE_ROWS = [
  {
    name: 'an announce blocked on an offline peer',
    async run(t) {
      const { node, op, reads } = await offlineOwnerHolder(t)
      node.append(op).catch(() => {})
      assert.ok(await until(async () => reads() > 0, 5_000), 'the announce waits for the owner')
      const removed = await settle(node.removeSavedMedia({ include: [] }), 15_000)
      assert.notEqual(removed, 'still waiting', 'Remove all saved media finishes')
      assert.equal(await heldHere(node, op), true, 'the file is kept')
    }
  },
  {
    name: 'an alias queued during the free',
    async run(t) {
      const { a, film } = await twoNodes(t)
      assert.equal(typeof a.removeSavedMedia, 'function', 'the node offers Remove all saved media')
      // Another entry for the same file is announced right after the remove has read the entries and is about to free
      // the file: it records the file as released first. When the blocks go, no entry other than the ticked one may
      // play from them.
      let announced = null
      const announce = () =>
        a.publishChannel({
          type: 'announce',
          id: 'imdb:tt7700032',
          title: 'Alias',
          size: film.size,
          sha256: film.sha256,
          blobs: film.blobs,
          blob: film.blob
        })
      const rename = fs.renameSync
      fs.renameSync = function (from, to) {
        const out = rename.call(this, from, to)
        if (!announced && String(to).endsWith('released-owned.json'))
          announced = announce().catch((err) => err)
        return out
      }
      syncBuiltinESMExports()
      const othersAtClear = []
      const clear = Hypercore.prototype.clear
      Hypercore.prototype.clear = async function (...args) {
        if (b4a.toString(this.key, 'hex') === film.blobs) {
          await a.channel.update()
          let others = 0
          for await (const n of a.channel.view.createReadStream()) {
            const op = decodeOp(n.value)
            if (op?.type === 'announce' && op.blobs === film.blobs && op.id !== film.id) others++
          }
          othersAtClear.push(others)
        }
        return clear.apply(this, args)
      }
      t.after(() => {
        fs.renameSync = rename
        syncBuiltinESMExports()
        Hypercore.prototype.clear = clear
      })

      await a.removeSavedMedia({ include: [film.key] })
      assert.ok(announced, 'the other entry was announced during the remove')
      const alias = await announced
      assert.equal(
        alias instanceof Error ? alias.message : null,
        'Blob core was freed on this device before announcement',
        'an alias queued during the free is refused'
      )
      assert.deepEqual(
        othersAtClear,
        othersAtClear.map(() => 0),
        'no other entry plays from the file when it is freed'
      )
      const rows = await a.search(null)
      assert.equal(rows.find((r) => r.key === film.key)?.local, false, 'the file was freed')
      assert.equal(
        rows.some((r) => r.id === 'imdb:tt7700032'),
        false,
        'a refused entry is not listed'
      )
    }
  },
  {
    name: 'an alias after the free',
    async run(t) {
      const { a, film } = await twoNodes(t)
      assert.equal(typeof a.removeSavedMedia, 'function', 'the node offers Remove all saved media')
      await a.removeSavedMedia({ include: [film.key] })
      const freed = (await a.search(null)).find((r) => r.key === film.key)
      assert.equal(freed?.local, false, 'the file was freed')
      const alias = await a
        .publishChannel({ ...aliasOf(film), id: 'imdb:tt7700034', title: 'Late alias' })
        .catch((err) => err)
      assert.equal(
        alias instanceof Error ? alias.message : null,
        null,
        'an alias after the free is accepted'
      )
      const rows = await a.search(null)
      assert.ok(
        rows.some((r) => r.key === alias.key),
        'the alias is listed, to play from the peers that hold the file'
      )
    }
  },
  {
    name: 'a save that timed out',
    async run(t) {
      const { node, op } = await offlineOwnerHolder(t)
      const saved = await settle(node.append(op, { unadmittedWaitMs: 300 }), 3_000)
      assert.equal(saved?.code, 'CHANNEL_NOT_WRITABLE', 'the save timed out')
      // Under the remove's own 5 s wait: the gate is free once the save stopped waiting.
      const removed = await settle(node.removeSavedMedia({ include: [] }), 4_000)
      assert.notEqual(
        removed,
        'still waiting',
        'Remove all saved media gets the gate the save gave up'
      )
      assert.equal(await heldHere(node, op), true, 'the file the save still waits to list is kept')
    }
  }
]
for (const row of ANNOUNCE_ROWS) {
  test(`Remove all saved media and an announce: ${row.name}`, (t) => row.run(t))
}

test('Remove all saved media: an offline publish keeps an unpinned peer copy without a late clear', async (t) => {
  const { a, film, links } = await twoNodes(t, {}, {}, 18 * 512 * 1024)
  const { node, reads, serve } = await offlineOwnerHolder(t)
  links.push(link(a, node))
  const opened = await node.openUri(film.magnetUrl)
  await node.pin(opened.entry.key, true)
  assert.ok(await until(() => heldHere(node, film), 20_000), 'the pin fetched the peer copy')
  links.pop()()

  const before = reads()
  const blocked = node
    .append(
      { ...aliasOf(film), id: 'imdb:tt7700062', title: 'Peer copy' },
      { unadmittedWaitMs: 15_000 }
    )
    .catch((err) => err)
  assert.ok(await until(async () => reads() > before, 5_000), 'the publish waits for the owner')
  const removed = await settle(node.removeSavedMedia({}), 10_000)
  node.setCacheMaxBytes(512 * 1024)
  const enforce = async () => {
    for (let pass = 0; pass < 2; pass++) {
      const result = await node.enforceCacheCeiling({ keepHex: film.blobs })
      assert.equal(result.evicted, 0, 'pending media is protected')
    }
    return true
  }
  const [watch, passes] = await Promise.all([
    settle(node.openUri(film.magnetUrl), 3_000),
    settle(enforce(), 3_000)
  ])
  node.setCacheMaxBytes(0)
  serve(new Error('Owner disconnected'))
  assert.equal(passes, true, 'both enforcement passes finish before admission')
  assert.equal(watch?.entry?.key, opened.entry.key, 'the watch opens before the owner responds')
  assert.notEqual(removed, 'still waiting', 'remove finishes behind the offline publisher')
  assert.equal(removed.clearedBytes, 0, 'the busy copy was skipped')
  assert.deepEqual(await node.pins(), [], 'the pin was released')
  assert.equal((await blocked).message, 'Owner disconnected', 'the pending write failed')
  // Queue behind any delayed clear.
  const openedCore = await settle(node.blobCore(film.blobs), 5_000)
  assert.ok(openedCore?.opened, 'the gate reopened')
  assert.ok(await heldHere(node, film), 'the skipped copy survives the gate opening')
  await node.clearCache(null)
  assert.equal(await heldHere(node, film), false, 'a new clear frees the unpinned copy')
})

test('Remove all saved media: a relay stops advertising the pinned copy it frees', async (t) => {
  const { a, b, film, topic, links } = await twoNodes(t, { announceCache: true })
  links.push(link(a, b))
  const opened = await b.openUri(film.magnetUrl)
  await b.pin(opened.entry.key, true)
  const whole = await until(
    async () =>
      (await b.search(null)).find((r) => r.key === opened.entry.key)?.cachedBytes >= film.size,
    20_000
  )
  assert.ok(whole, 'the relay holds the whole pinned copy')
  assert.ok(
    await until(async () => (await b.search(null)) && advertisedOn(b, topic), 10_000),
    'the relay advertises its whole copy'
  )
  links.pop()()
  assert.equal(typeof b.removeSavedMedia, 'function', 'the node offers Remove all saved media')
  await b.removeSavedMedia({})
  const row = (await b.search(null)).find((r) => r.key === opened.entry.key)
  assert.ok(!(row?.cachedBytes > 0), 'the pinned copy is freed')
  assert.equal(advertisedOn(b, topic), false, 'the freed copy is no longer advertised')
})

// A file this device frees while a session of it is open: every place that tells peers the file is here reads what is
// left on disk, not a count the open session kept from before the free. A `freed` row asks right after the blocks are
// freed, while the open session still stands and the file's gate is held; a `done` row asks once the remove returns,
// after the catalog refresh Clear Cache runs while that session is still open.
const FREED_WHILE_OPEN = [
  {
    name: 'a catalog refresh does not offer it',
    at: 'done',
    ask: async (a, film, topic) => {
      await a.search(null)
      return advertisedOn(a, topic)
    },
    expect: false
  },
  {
    name: 'the seed list for relays does not carry it',
    at: 'freed',
    ask: (a, film) => a.seedableCores({ includeCached: true }).some((c) => c.key === film.blobs),
    expect: false
  }
]
for (const row of FREED_WHILE_OPEN) {
  test(`Remove all saved media, freed while open: ${row.name}`, async (t) => {
    const { a, film, topic } = await twoNodes(t, {}, { announceCache: true })
    assert.equal(typeof a.removeSavedMedia, 'function', 'the node offers Remove all saved media')
    const open = await a.blobCore(film.blobs)
    const isFilm = (core) => Boolean(core.key) && b4a.toString(core.key, 'hex') === film.blobs
    let freed = false
    let asked = false
    let answer
    const clear = Hypercore.prototype.clear
    const close = Hypercore.prototype.close
    Hypercore.prototype.clear = async function (...args) {
      const out = await clear.apply(this, args)
      if (isFilm(this)) freed = true
      return out
    }
    // The short-lived session that freed the blocks closes; the open one stays.
    Hypercore.prototype.close = async function (...args) {
      if (row.at === 'freed' && freed && !asked && this !== open && isFilm(this)) {
        asked = true
        answer = row.ask(a, film, topic)
      }
      return close.apply(this, args)
    }
    t.after(() => {
      Hypercore.prototype.clear = clear
      Hypercore.prototype.close = close
    })
    await a.removeSavedMedia({ include: [film.key] })
    assert.ok(freed, 'the file was freed')
    if (row.at === 'done') answer = await row.ask(a, film, topic)
    assert.equal(answer, row.expect, 'told peers from what is left on disk')
  })
}

for (const legacy of [false, true]) {
  const title = legacy ? 'legacy slot' : 'file'
  test(`Remove all saved media: a replay of a freed ${title} prefetches and recovers from a stalled peer`, (t) =>
    replayWithStall(t, legacy))
}

async function replayWithStall(t, legacy) {
  const { a, b, bytes, film: dedicated, links } = await twoNodes(t)
  let film = dedicated
  if (legacy) {
    const slot = a.store.get({ name: 'blobs' })
    await slot.ready()
    const blob = await new Hyperblobs(slot, { blockSize: 512 * 1024 }).put(bytes)
    film = await a.publishChannel({
      type: 'announce',
      id: 'imdb:tt0088763',
      title: 'Legacy',
      size: bytes.length,
      sha256: sha256(bytes),
      blobs: slot.key.toString('hex'),
      blob
    })
    await slot.close()
  }
  const peerCore = b.store.get({ key: b4a.from(film.blobs, 'hex') })
  await peerCore.ready()
  links.push(link(a, b))
  await peerCore.download({ start: 0, end: film.blob.blockOffset + film.blob.blockLength }).done()
  links.pop()()
  assert.equal(typeof a.removeSavedMedia, 'function', 'the node offers Remove all saved media')
  await a.removeSavedMedia({ include: [film.key] })

  const resolved = await a.resolveBlob(b4a.from(film.blobs, 'hex'), { blob: film.blob })
  assert.equal(resolved.active, true, 'a missing span enables prefetch and stall recovery')
  assert.equal(advertisedOn(a, hypercoreCrypto.discoveryKey(resolved.key)), false)
  // Prefetch: a read from the second block downloads its window ahead of the player.
  const windows = []
  const download = Hypercore.prototype.download
  Hypercore.prototype.download = function (range) {
    if (range?.linear && b4a.toString(this.key, 'hex') === film.blobs) windows.push(range.start)
    return download.call(this, range)
  }
  t.after(() => {
    Hypercore.prototype.download = download
  })
  links.push(link(a, b))
  const listed = (await a.search(null)).find((r) => r.key === film.key)
  const from = 512 * 1024
  const part = await fetch(listed.streamUrl, { headers: { Range: `bytes=${from}-${from + 999}` } })
  const got1 = Buffer.from(await part.arrayBuffer())
  assert.ok(b4a.equals(got1, bytes.subarray(from, from + 1000)), 'the range plays')
  assert.ok(windows.includes(film.blob.blockOffset + 1), 'the read prefetched its window')
  links.pop()()

  // Stall recovery: the peer goes silent; the read closes that connection and finishes over a fresh one.
  const { blobSpecEncoding, createMediaSessionManager } = await import('../src/media-session.js')
  let joins = 0
  let cutFirst = null
  const join = () => {
    joins++
    let silent = false
    const s1 = b.store.replicate(true)
    const s2 = a.store.replicate(false)
    for (const s of [s1, s2]) s.on('error', () => {})
    s1.on('data', (d) => {
      if (!silent) s2.write(d)
    })
    s2.pipe(s1)
    s2.once('close', () => {
      s1.destroy()
      if (joins === 1) join()
    })
    links.push(() => {
      s1.destroy()
      s2.destroy()
    })
    cutFirst ??= () => (silent = true)
  }
  join()
  const replay = a.store.get({ key: b4a.from(film.blobs, 'hex') })
  await replay.ready()
  await until(() => replay.peers.length > 0, 5_000)
  cutFirst()
  const mgr = createMediaSessionManager({
    getStore: () => a.store.session(),
    resolveBlob: a.resolveBlob,
    stallMs: 300
  })
  t.after(() => mgr.abortAll())
  const session = await mgr.open({
    kind: 'p2p',
    key: 'replay',
    blobs: film.blobs,
    blobSpec: (await import('compact-encoding')).default.encode(blobSpecEncoding, film.blob),
    purpose: 'play'
  })
  const got = []
  const read = mgr.readStream(
    { handle: session.handle, offset: 0, length: bytes.length },
    async (ch) => {
      got.push(ch)
    }
  )
  const outcome = await Promise.race([
    read.then(() => 'done'),
    new Promise((r) => setTimeout(r, 5_000, 'still waiting'))
  ])
  assert.equal(outcome, 'done', 'a read on a silent peer finishes over a fresh connection')
  assert.equal(joins, 2, 'the silent connection was replaced')
  assert.equal(sha256(Buffer.concat(got)), sha256(bytes), 'the replay plays whole')
  await replay.close()
}
