// Guards against a fixture publisher's media reaching normal browsing: a fixture node must
// mark everything it writes synthetic, and must not run on the public swarm.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { createNode } from '../src/index.js'

const open = (storage, extra = {}) =>
  createNode({ storage, bootstrap: [], worklet: true, streamServer: false, ...extra })

const blob = () => Readable.from([randomBytes(4096)])

test('a fixture node marks its media synthetic so normal browsing never lists it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-fixture-writer-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const fixture = await open(dir, { fixture: true })
  try {
    await fixture.publish({ id: 'imdb:tt9300001', title: 'Pin Test Film', year: 2026 }, blob())
    const entry = (await fixture.publicEntries()).find((e) => e.id === 'imdb:tt9300001')
    assert.equal(entry?.synthetic, true, 'an unflagged fixture publish is marked synthetic')
    assert.deepEqual(
      (await fixture.search()).map((it) => it.id),
      ['imdb:tt9300001'],
      'the fixture node lists its own fixtures'
    )
    await assert.rejects(
      fixture.publish({ id: 'imdb:tt9300002', title: 'Pin Test Film', synthetic: false }, blob()),
      /A fixture node publishes only synthetic media/
    )
    const op = await fixture.put({ id: 'imdb:tt9300003', title: 'x' }, blob())
    const unflagged = { ...op }
    delete unflagged.synthetic
    await assert.rejects(fixture.append(unflagged), /A fixture node publishes only synthetic media/)
  } finally {
    await fixture.close()
  }

  const normal = await open(dir)
  try {
    assert.deepEqual(await normal.search(), [])
    assert.deepEqual(await normal.search('imdb:tt9300001'), [])
  } finally {
    await normal.close()
  }
})

test('a fixture node refuses to start without a test swarm', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-fixture-swarm-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const p = createNode({ storage: dir, fixture: true, worklet: true, streamServer: false })
  p.then(
    (n) => n.close(),
    () => {}
  )
  await assert.rejects(p, /A fixture node needs a test swarm/)
})
