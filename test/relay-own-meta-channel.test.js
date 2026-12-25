// The relay's own metadata channel (meta-channel.json). Followers know only its key, so a relay that starts writing to
// another channel leaves them behind without a word. Every case asserts the key in the saved file and the own channel
// that is open. The first part runs the relay's controller and key file on real nodes; the last test runs bin/relay.js.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createAutoMirrorController, createRelayPersistence } from '../src/relay-helpers.js'

const root = new URL('..', import.meta.url).pathname
const HEX = /^[0-9a-f]{64}$/
// A closed local port: every title the mirror looks up fails, and nothing leaves the machine.
const cinemetaUrl = 'http://127.0.0.1:9'
let testnet = null

before(async () => {
  testnet = await createTestnet(3)
})
after(async () => {
  await testnet?.destroy()
})

function folder(t) {
  const storage = mkdtempSync(join(tmpdir(), 'relay-own-meta-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  return storage
}
const keyFile = (storage) => join(storage, 'meta-channel.json')
const savedKey = (storage) =>
  existsSync(keyFile(storage)) ? JSON.parse(readFileSync(keyFile(storage), 'utf8')).key : null

// One run of the relay on `storage`. `openError(key)` true makes that channel fail to open; `overrides` replaces parts
// of the key file helpers.
async function openRelay(t, storage, { openError = () => false, overrides = {} } = {}) {
  const real = await createNode({ storage, bootstrap: testnet.bootstrap })
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await ctrl.wait()
    await real.close()
  }
  t.after(close)
  let runs = 0
  const created = []
  const relay = { openError, created, close }
  const node = {
    // The first thing a mirror run asks, once it has its channel.
    search: async () => {
      runs++
      return []
    },
    meta: {
      ...real.meta,
      addSource: async (key, opts) => {
        if (relay.openError(key)) throw new Error('the disk said no')
        return real.meta.addSource(key, opts)
      },
      createChannel: async (opts) => {
        const channel = await real.meta.createChannel(opts)
        created.push(channel.key)
        return channel
      }
    }
  }
  const values = { autoMirrorMetadata: true, metaSources: [], cinemetaUrl }
  const cfg = (name) => values[name]
  const persistence = createRelayPersistence({ storage, env: {}, cfg, getNode: () => node })
  const ctrl = createAutoMirrorController({
    cfg,
    ...persistence,
    ...overrides,
    getStateNode: () => node,
    isShuttingDown: () => false
  })
  relay.run = async () => {
    ctrl.trigger()
    ctrl.trigger()
    await ctrl.wait()
  }
  relay.own = () =>
    real.meta
      .listSources()
      .filter((s) => s.writable)
      .map((s) => s.key)
  // Whether the relay has mirrored since the last call, with the channel `key` as its only writable one.
  relay.mirroredInto = (key) => {
    const ran = runs > 0
    runs = 0
    return ran && relay.own().length === 1 && relay.own()[0] === key
  }
  await relay.run()
  return relay
}

// A relay that has run once: its folder and the key its followers use.
async function founded(t) {
  const storage = folder(t)
  const relay = await openRelay(t, storage)
  await relay.close()
  const key = savedKey(storage)
  assert.match(key, HEX)
  return { storage, key }
}

test('missing file: two triggers at once create one channel, and a restart keeps it', async (t) => {
  const storage = folder(t)
  const first = await openRelay(t, storage)
  assert.equal(first.created.length, 1, 'one channel')
  const key = savedKey(storage)
  assert.equal(key, first.created[0], 'its key is saved')
  assert.ok(first.mirroredInto(key))
  await first.close()

  const second = await openRelay(t, storage)
  assert.deepEqual(second.created, [])
  assert.equal(savedKey(storage), key)
  assert.ok(second.mirroredInto(key), 'a restart goes on in the same channel')
})

test('open error: the key stays, and the next trigger goes on in the same channel', async (t) => {
  const { storage, key } = await founded(t)
  const relay = await openRelay(t, storage, { openError: () => true })
  assert.equal(savedKey(storage), key, 'followers keep the key they have')
  assert.deepEqual(relay.created, [])
  relay.openError = () => false
  await relay.run()
  assert.equal(savedKey(storage), key)
  assert.ok(relay.mirroredInto(key))
})

test('open read-only: the key stays and no second channel appears', async (t) => {
  const { key } = await founded(t)
  // Another folder has the saved key but not the channel's signing key, as after a partial restore.
  const storage = folder(t)
  writeFileSync(keyFile(storage), JSON.stringify({ key }))
  const relay = await openRelay(t, storage)
  await relay.run()
  assert.equal(savedKey(storage), key)
  assert.deepEqual(relay.created, [])
  assert.deepEqual(relay.own(), [])
})

test('removed while it is opening: it does not come back, and its key stays', async (t) => {
  const { storage, key } = await founded(t)
  const { saveMetaChannelKey } = createRelayPersistence({ storage, env: {}, cfg: () => null })
  const relay = await openRelay(t, storage, {
    openError: (opening) => {
      saveMetaChannelKey(opening, { paused: true })
      return false
    }
  })
  assert.deepEqual(relay.own(), [], 'the channel is off')
  assert.deepEqual(relay.created, [])
  assert.equal(savedKey(storage), key)
})

for (const [name, content] of [
  ['cut-off JSON', '{"key": "ab'],
  ['JSON without a channel key', '{"key": "not a key"}'],
  ['an empty file', ''],
  ['a path that cannot be read as a file', null]
]) {
  test(`damaged key file, ${name}: left as it is, and used again once repaired`, async (t) => {
    const { storage, key } = await founded(t)
    unlinkSync(keyFile(storage))
    if (content === null) mkdirSync(keyFile(storage))
    else writeFileSync(keyFile(storage), content)
    const relay = await openRelay(t, storage)
    await relay.run()
    assert.deepEqual(relay.created, [], 'a damaged file is not a missing one')
    if (content === null) rmdirSync(keyFile(storage))
    else assert.equal(readFileSync(keyFile(storage), 'utf8'), content)
    writeFileSync(keyFile(storage), JSON.stringify({ key }))
    await relay.run()
    assert.equal(savedKey(storage), key)
    assert.ok(relay.mirroredInto(key))
  })
}

test('a key that cannot be saved: many triggers make one channel, saved once the disk allows', async (t) => {
  const storage = folder(t)
  let full = true
  const { saveMetaChannelKey } = createRelayPersistence({ storage, env: {}, cfg: () => null })
  const relay = await openRelay(t, storage, {
    overrides: {
      saveMetaChannelKey: (...args) => {
        if (full) throw new Error('disk full')
        return saveMetaChannelKey(...args)
      }
    }
  })
  for (let i = 0; i < 4; i++) await relay.run()
  assert.equal(relay.created.length, 1, 'five failed runs made one channel')
  assert.equal(savedKey(storage), null)
  full = false
  await relay.run()
  assert.equal(relay.created.length, 1)
  assert.equal(savedKey(storage), relay.created[0])
  assert.ok(relay.mirroredInto(relay.created[0]))
})

// Nothing on disk names the channel of a relay that ended before any save worked. It mirrored nothing into it.
test('a key that was never saved: the next start saves one new channel and keeps it', async (t) => {
  const storage = folder(t)
  const fail = () => {
    throw new Error('disk full')
  }
  const relay = await openRelay(t, storage, { overrides: { saveMetaChannelKey: fail } })
  await relay.run()
  assert.equal(relay.created.length, 1)
  assert.equal(
    relay.mirroredInto(relay.created[0]),
    false,
    'nothing is mirrored before the key is safe'
  )
  await relay.close()
  const next = await openRelay(t, storage)
  const key = savedKey(storage)
  assert.deepEqual(next.created, [key])
  assert.ok(next.mirroredInto(key))
  await next.close()
  const later = await openRelay(t, storage)
  assert.deepEqual(later.created, [])
  assert.equal(savedKey(storage), key)
})

// The first channel's key was never saved, so no mirror run had written to it yet. The next start creates another
// one, once, and keeps that.
test('killed between create and save: the next start saves one channel and keeps it', async (t) => {
  const storage = folder(t)
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { writeSync } from 'node:fs'
      import { createNode } from './src/index.js'
      import { createAutoMirrorController, createRelayPersistence } from './src/relay-helpers.js'
      const storage = process.env.STORAGE
      const node = await createNode({ storage, bootstrap: JSON.parse(process.env.BOOTSTRAP) })
      const cfg = (name) => ({ autoMirrorMetadata: true, metaSources: [] })[name]
      createAutoMirrorController({
        cfg,
        ...createRelayPersistence({ storage, env: {}, cfg, getNode: () => node }),
        saveMetaChannelKey: (key) => {
          writeSync(1, 'created ' + key)
          process.kill(process.pid, 'SIGKILL')
        },
        getStateNode: () => node,
        isShuttingDown: () => false
      }).trigger()`
    ],
    {
      cwd: root,
      env: { ...process.env, STORAGE: storage, BOOTSTRAP: JSON.stringify(testnet.bootstrap) },
      stdio: ['ignore', 'pipe', 'inherit']
    }
  )
  let out = ''
  child.stdout.on('data', (chunk) => (out += chunk))
  const [, signal] = await once(child, 'close')
  assert.equal(signal, 'SIGKILL')
  const lost = out.match(/created ([0-9a-f]{64})/)?.[1]
  assert.match(lost, HEX, 'the channel existed when the process died')
  assert.equal(savedKey(storage), null)

  const next = await openRelay(t, storage)
  const key = savedKey(storage)
  assert.deepEqual(next.created, [key])
  assert.notEqual(key, lost)
  assert.ok(next.mirroredInto(key))
  await next.close()
  const later = await openRelay(t, storage)
  assert.deepEqual(later.created, [])
  assert.equal(savedKey(storage), key)
  assert.deepEqual(later.own(), [key])
})

test('a relay whose channel was already replaced stays on the newer one', async (t) => {
  const { storage, key: older } = await founded(t)
  unlinkSync(keyFile(storage))
  const replaced = await openRelay(t, storage)
  const newer = savedKey(storage)
  assert.notEqual(newer, older)
  await replaced.close()

  for (const fails of [false, true, false]) {
    const relay = await openRelay(t, storage, { openError: () => fails })
    assert.equal(savedKey(storage), newer, 'the newer key stays saved')
    assert.deepEqual(relay.created, [])
    assert.deepEqual(relay.own(), fails ? [] : [newer], 'the older channel is not opened')
    assert.equal(relay.mirroredInto(newer), !fails)
    await relay.close()
  }
})

// bin/relay.js under Bare on the testnet, with its web API. `stop` waits for the process to end.
async function startRelay(t, storage) {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  probe.close()
  await once(probe, 'close')
  const proc = spawn(join(root, 'node_modules/.bin/bare'), [join(root, 'bin/relay.js')], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: storage,
      PEARTUBE_STORAGE: storage,
      PEARTUBE_API_PORT: String(port),
      PEARTUBE_API_HOST: '127.0.0.1',
      PEARTUBE_BOOTSTRAP: testnet.bootstrap.map((b) => `${b.host}:${b.port}`).join(','),
      PEARTUBE_AUTO_MIRROR_METADATA: '1',
      PEARTUBE_CINEMETA_URL: cinemetaUrl
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const exited = once(proc, 'exit')
  const stop = async () => {
    proc.kill('SIGTERM')
    await exited
  }
  t.after(stop)
  const logs = []
  createInterface({ input: proc.stderr }).on('line', (line) => logs.push(line))
  await new Promise((resolve, reject) => {
    createInterface({ input: proc.stdout }).on('line', (line) => {
      logs.push(line)
      if (line.includes('relay ready')) resolve()
    })
    exited.then(() => reject(new Error('relay exited: ' + logs.join('\n'))))
  })
  const send = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body && JSON.stringify(body)
    })
    const data = await res.json()
    assert.equal(res.status, 200, `${method} ${path}: ${JSON.stringify(data)}`)
    return data
  }
  const own = async () =>
    (await send('GET', '/v1/meta/sources')).sources.filter((s) => s.writable).map((s) => s.key)
  return { logs, send, own, stop }
}

async function until(fn, label) {
  for (const end = Date.now() + 30_000; ;) {
    if (await fn()) return
    if (Date.now() > end) assert.fail('Timed out: ' + label)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

test(
  'bin/relay.js: removing the own channel stops it, following it again goes on with it',
  {
    timeout: 240_000
  },
  async (t) => {
    const storage = folder(t)
    let relay = await startRelay(t, storage)
    await until(() => savedKey(storage), 'first channel saved')
    const key = savedKey(storage)
    assert.deepEqual(await relay.own(), [key])

    // Removed in the web page: it leaves the list, its key does not leave the disk.
    await relay.send('DELETE', `/v1/meta/sources/${key}`)
    assert.equal(savedKey(storage), key, 'the key is kept')
    assert.deepEqual(await relay.own(), [])
    // Another channel followed meanwhile does not bring it back.
    await relay.send('POST', '/v1/meta/sources', { key: 'ab'.repeat(32) })
    assert.deepEqual(await relay.own(), [])

    await relay.stop()
    relay = await startRelay(t, storage)
    await until(() => relay.logs.some((l) => l.includes('own metadata channel is off')), 'said so')
    assert.deepEqual(await relay.own(), [], 'still off after a restart, and not replaced')
    assert.equal(savedKey(storage), key)

    await relay.send('POST', '/v1/meta/sources', { key })
    assert.deepEqual(await relay.own(), [key], 'followed again: the same channel, still writable')
    await relay.stop()
    relay = await startRelay(t, storage)
    await until(async () => (await relay.own()).length, 'own channel open after the restart')
    assert.deepEqual(await relay.own(), [key])
    assert.equal(savedKey(storage), key)

    // The page has no key to paste once the channel is gone from its list; its auto-mirror switch brings it back.
    await relay.send('DELETE', `/v1/meta/sources/${key}`)
    await relay.send('PUT', '/v1/settings', { autoMirrorMetadata: false })
    await relay.send('PUT', '/v1/settings', { autoMirrorMetadata: true })
    await until(async () => (await relay.own()).length, 'own channel open after the switch')
    assert.deepEqual(await relay.own(), [key])
    assert.equal(savedKey(storage), key)
  }
)
