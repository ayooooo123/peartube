import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAutoMirrorController, createRelayPersistence } from '../src/relay-helpers.js'

const OLD = 'ab'.repeat(32)
const NEW = 'cd'.repeat(32)
const ON = { autoMirrorMetadata: true, privateRouting: false, p2pOnlyMetadata: false }

function storageWith(t, saved) {
  const storage = mkdtempSync(join(tmpdir(), 'relay-meta-channel-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  if (saved) writeFileSync(join(storage, 'meta-channel.json'), JSON.stringify(saved))
  return storage
}

const savedFile = (storage) => {
  const file = join(storage, 'meta-channel.json')
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}

// A relay's own metadata channel is founded only when none is saved. A saved one that cannot be written (its corestore
// is gone) or that the operator unfollowed is reported and never replaced: subscribers follow its key.
test('the auto-mirror founds a metadata channel only on first setup and reports a lost or paused one', async (t) => {
  const cases = [
    {
      name: 'first setup',
      saved: null,
      open: null,
      calls: ['createChannel'],
      file: { key: NEW },
      state: 'ok',
      key: NEW
    },
    {
      name: 'writable saved channel',
      saved: { key: OLD },
      open: () => ({ writable: true }),
      calls: [`addSource ${OLD}`],
      file: { key: OLD },
      state: 'ok',
      key: OLD
    },
    {
      name: 'read-only saved channel',
      saved: { key: OLD },
      open: () => ({ writable: false }),
      calls: [`addSource ${OLD}`],
      file: { key: OLD },
      state: 'lost',
      key: OLD,
      error: /not writable here \(it opened read-only\)/
    },
    {
      name: 'saved channel that fails to open',
      saved: { key: OLD },
      open: () => {
        throw new Error('boom')
      },
      calls: [`addSource ${OLD}`],
      file: { key: OLD },
      state: 'lost',
      key: OLD,
      error: /not writable here \(boom\)/
    },
    {
      name: 'unfollowed saved channel',
      saved: { key: OLD, paused: true },
      open: () => ({ writable: true }),
      calls: [],
      file: { key: OLD, paused: true },
      state: 'paused',
      key: OLD
    }
  ]
  for (const c of cases) {
    const storage = storageWith(t, c.saved)
    const persistence = createRelayPersistence({
      storage,
      env: {},
      cfg: () => false,
      getNode: () => null
    })
    const calls = []
    // Mirroring itself is out of scope: the fake node "shuts down" once the channel step is done.
    let stopped = false
    const node = {
      meta: {
        addSource: async (key) => {
          calls.push(`addSource ${key}`)
          stopped = true
          return c.open(key)
        },
        createChannel: async () => {
          calls.push('createChannel')
          stopped = true
          return { key: NEW }
        }
      }
    }
    const ctrl = createAutoMirrorController({
      cfg: (k) => ON[k],
      ...persistence,
      getStateNode: () => node,
      isShuttingDown: () => stopped
    })
    ctrl.trigger()
    await ctrl.wait()
    assert.deepEqual(calls, c.calls, c.name)
    assert.deepEqual(savedFile(storage), c.file, c.name)
    const status = ctrl.status?.()
    assert.equal(status?.state, c.state, c.name)
    assert.equal(status?.key, c.key, c.name)
    if (c.error) {
      assert.match(status.error, c.error, c.name)
      assert.ok(status.error.includes(join(storage, 'meta-channel.json')), c.name)
    } else assert.equal(status.error, '', c.name)
  }
})

test('unfollowing the own metadata channel pauses it instead of forgetting its key', (t) => {
  const cases = [
    {
      name: 'unfollowed',
      saved: { key: OLD },
      list: [{ key: NEW }],
      file: { key: OLD, paused: true }
    },
    {
      name: 'followed again',
      saved: { key: OLD, paused: true },
      list: [{ key: OLD }],
      file: { key: OLD }
    },
    { name: 'still followed', saved: { key: OLD }, list: [{ key: OLD }], file: { key: OLD } },
    { name: 'no own channel', saved: null, list: [], file: null }
  ]
  for (const c of cases) {
    const storage = storageWith(t, c.saved)
    const persistence = createRelayPersistence({
      storage,
      env: {},
      cfg: () => false,
      getNode: () => null
    })
    assert.equal(
      typeof persistence.noteMetaSources,
      'function',
      'relay persistence must expose noteMetaSources'
    )
    persistence.noteMetaSources(c.list)
    assert.deepEqual(savedFile(storage), c.file, c.name)
  }
})
