// Guards against a fixture publisher's media reaching normal browsing: a fixture node must
// mark everything it writes synthetic, and must not run on the public swarm.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createNode } from '../src/index.js'

const PUBLISHER = fileURLToPath(new URL('../scripts/publish-fixture.mjs', import.meta.url))
const publishFixture = (...args) =>
  spawnSync(process.execPath, [PUBLISHER, ...args], { encoding: 'utf8', timeout: 60_000 })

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

test('the fixture publisher marks its title synthetic and leaves no storage behind', () => {
  const before = new Set(readdirSync(tmpdir()).filter((f) => f.startsWith('peartube-fixture-')))
  const run = publishFixture('--bootstrap', 'none', '--title', 'Pin Test Film', '--once')
  assert.equal(run.status, 0, `publisher exited ${run.status}: ${run.stderr}`)
  const { channel, entry } = JSON.parse(run.stdout.trim().split('\n').at(-1))
  assert.match(channel, /^[0-9a-f]{64}$/)
  assert.equal(entry.title, 'Pin Test Film')
  assert.equal(entry.synthetic, true, 'the published entry is marked synthetic')
  const left = readdirSync(tmpdir()).filter(
    (f) => f.startsWith('peartube-fixture-') && !before.has(f)
  )
  assert.deepEqual(left, [], 'the temp storage is removed')
})

test('the fixture publisher refuses to run without a test swarm', () => {
  const run = publishFixture('--once')
  assert.notEqual(run.status, 0)
  assert.match(run.stderr, /--bootstrap is required/)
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
