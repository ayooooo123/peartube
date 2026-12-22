// Every way a sender opens a cast channel joins the receiver's peer on the node. Each failure or cancel on the way
// must leave that peer again: a peer left joined keeps the swarm dialing a TV that no session uses.
// Fails before: a channel open that failed or timed out, a failed call, a stopped or closed open and a dropped
// session all kept the receiver's peer joined.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http, { createServer } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import SecretStream from '@hyperswarm/secret-stream'
import { createCastController, idleCastState } from '../src/cast.js'
import { pairedToWire, serveControl, stateToWire } from '../src/cast-control.js'
import { createCastStreamRelay } from '../src/cast-relay.js'
import { createNodeMethods } from '../worklet/node-methods.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const TV = randomBytes(32).toString('hex')

const FILM = {
  id: 'film',
  title: 'Film',
  size: 10,
  sha256: '',
  blobs: randomBytes(32).toString('hex'),
  blob: { blockOffset: 0, blockLength: 1, byteOffset: 0, byteLength: 10 }
}

// A node whose peer joins are counted by owner, as src/node/peer-refs.js keeps them, and whose connections reach a
// TV that answers with `answer` and logs each command it gets in `commands`. The `faulted`-th connection (1-based)
// meets `fault`. `at(point, n)` runs at each wait of a cast: finding and warming the film, the dial, the TV serving
// the channel and the TV answering the subscribe.
function fakeNode(t, { fault, faulted, answer = (n, reply) => reply(), at = async () => {} }) {
  const owners = new Set()
  const conns = []
  const commands = []
  let dials = 0
  const node = {
    joined: () => owners.size,
    dials: () => dials,
    conns,
    commands,
    joinLanTopic() {},
    isLanConnection: () => false,
    async findEntry() {
      await at('resolve', faulted)
      return FILM
    },
    async search() {
      return [{ ...FILM, key: 'film-key', source: '', local: true }]
    },
    async warm() {
      await at('warm', faulted)
    },
    searchHolders: () => [],
    leavePeer(key, { owner = 'node' } = {}) {
      owners.delete(`${key}/${owner}`)
    },
    async connectPeer(key, { owner = 'node' } = {}) {
      const n = ++dials
      owners.add(`${key}/${owner}`)
      await at('connect', n)
      // As the node's own connectPeer: a peer that never connects is left before the dial rejects.
      if (n === faulted && fault === 'connect timeout') {
        await sleep(20)
        owners.delete(`${key}/${owner}`)
        throw new Error('The peer did not connect')
      }
      const a = new SecretStream(true)
      const b = new SecretStream(false)
      a.rawStream.pipe(b.rawStream).pipe(a.rawStream)
      a.on('error', () => {})
      b.on('error', () => {})
      t.after(() => {
        a.destroy()
        b.destroy()
      })
      conns.push(a)
      // A TV that serves no cast channel: the open waits out its 10 s timeout.
      if (n !== faulted || fault !== 'open times out') {
        const serve = () =>
          serveControl(b, {
            handlers: {
              pair: () =>
                answer(n, () =>
                  pairedToWire({ deviceId: 'tv', name: 'TV', publicKey: TV, token: 't' })
                ),
              subscribe: async () => {
                await at('subscribe', n)
                return stateToWire(idleCastState())
              },
              command: async (wire) => {
                if (wire.action === 'stop') await at('stop', n)
                commands.push({ n, action: wire.action, url: wire.magnetUrl })
                if (wire.action === 'load') {
                  node.playing = wire.magnetUrl
                  await at('load', n)
                }
                return answer(n, () => stateToWire(idleCastState()))
              }
            }
          })
        at('open', n).then(serve)
      }
      return a
    }
  }
  return node
}

function worker(t, { lan, at } = {}) {
  const storage = mkdtempSync(join(tmpdir(), 'peartube-worker-cast-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  writeFileSync(
    join(storage, 'cast-receivers.json'),
    JSON.stringify([
      { id: 'tv', name: 'TV', publicKey: TV, token: 't' },
      { id: 'b', name: 'B', publicKey: randomBytes(32).toString('hex'), token: 'b' }
    ])
  )
  const node = fakeNode(t, { at })
  const cast = createCastController({
    storage,
    getNode: () => node,
    getLanHost: () => '192.168.1.25'
  })
  t.after(() => cast.close())
  const methods = createNodeMethods({
    ensureCast: async () => cast,
    castOnLan: async () => {
      await lan
      return cast
    }
  })
  return { methods, node }
}

for (const method of ['castStop', 'castControl']) {
  test(`${method} during worker LAN setup prevents playback on the TV`, async (t) => {
    const lan = Promise.withResolvers()
    const { methods, node } = worker(t, { lan: lan.promise })
    const play = methods.castPlay({ receiverId: 'tv', streamUrl: 'https://media.example/film.mp4' })
    // castControl has no session to stop yet and says so; it must still cancel the Play.
    await Promise.allSettled([methods[method]({ action: 'stop' })])
    lan.resolve()
    const [result] = await Promise.allSettled([play])
    assert.deepEqual(node.commands, [])
    assert.equal(node.playing, undefined)
    assert.equal(result.status, 'rejected')
  })
}

for (const point of ['subscribe', 'load']) {
  test(`Stop succeeds when the TV answers a pending ${point} before it`, async (t) => {
    const waiting = Promise.withResolvers()
    const answer = Promise.withResolvers()
    const stopping = Promise.withResolvers()
    const stopped = Promise.withResolvers()
    const { methods, node } = worker(t, {
      async at(where, n) {
        if (where === point && n === 2) {
          waiting.resolve()
          await answer.promise
        }
        if (where === 'stop') {
          stopping.resolve()
          await stopped.promise
        }
      }
    })
    await methods.castPlay({ receiverId: 'tv', streamUrl: 'https://media.example/A' })
    const next = Promise.allSettled([
      methods.castPlay({ receiverId: 'tv', streamUrl: 'https://media.example/B' })
    ])
    await waiting.promise
    const stop = Promise.allSettled([methods.castControl({ action: 'stop' })])
    // A Stop that fails before it reaches the TV settles without `stopping`.
    await Promise.race([stopping.promise, stop])
    answer.resolve()
    // The replaced Play may only end, and close the channel, once the TV has answered Stop.
    await Promise.race([next, sleep(200)])
    stopped.resolve()
    const [result] = await stop
    assert.equal(result.status, 'fulfilled', result.reason?.message)
    assert.equal((await next)[0].status, 'rejected')
    assert.equal(node.commands.at(-1).action, 'stop')
    assert.equal((await methods.castStatus()).session, null)
  })
}

async function serveFilm(t, bytes) {
  const server = createServer((req, res) => res.end(bytes))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  return `http://127.0.0.1:${server.address().port}/film`
}

test('a replaced Play neither exposes its stream nor revokes the one on the TV', async (t) => {
  const relay = createCastStreamRelay()
  t.after(() => relay.close())
  const url = await relay.expose(await serveFilm(t, 'film B'), '192.168.1.25')
  const [old] = await Promise.allSettled([
    relay.expose(await serveFilm(t, 'film A'), '192.168.1.25', () => {
      throw new Error('A newer cast or stop replaced this one')
    })
  ])
  const response = await fetch(url.replace('192.168.1.25', '127.0.0.1'))
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'film B')
  assert.equal(old.status, 'rejected')
})

const refused = (url) =>
  fetch(url.replace('192.168.1.25', '127.0.0.1')).then(
    (res) => `answered ${res.status}`,
    (err) => err.cause?.code
  )

test('closing the relay leaves no LAN port open after two Plays start it together', async (t) => {
  const film = await serveFilm(t, 'film')
  const relay = createCastStreamRelay()
  const urls = await Promise.all([1, 2].map(() => relay.expose(film, '192.168.1.25')))
  await relay.close()
  assert.deepEqual(await Promise.all(urls.map(refused)), ['ECONNREFUSED', 'ECONNREFUSED'])
})

test('a relay whose LAN port failed to open opens one for the next Play', async (t) => {
  const film = await serveFilm(t, 'film')
  const original = http.createServer
  t.after(() => {
    http.createServer = original
    syncBuiltinESMExports()
  })
  // The first listener fails to bind, as when the network has no free port for a moment.
  http.createServer = (...args) => {
    http.createServer = original
    syncBuiltinESMExports()
    const server = original(...args)
    server.listen = () => {
      process.nextTick(() => server.emit('error', new Error('listen EADDRINUSE')))
      return server
    }
    return server
  }
  syncBuiltinESMExports()
  const relay = createCastStreamRelay()
  t.after(() => relay.close())
  await assert.rejects(relay.expose(film, '192.168.1.25'), /EADDRINUSE/)
  const [next] = await Promise.allSettled([relay.expose(film, '192.168.1.25')])
  assert.equal(next.status, 'fulfilled', next.reason?.message)
  const response = await fetch(next.value.replace('192.168.1.25', '127.0.0.1'))
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'film')
})

test('closing the relay while its LAN port opens closes that port', async (t) => {
  const film = await serveFilm(t, 'film')
  const relay = createCastStreamRelay()
  const exposing = relay.expose(film, '192.168.1.25')
  await relay.close()
  assert.equal(await refused(await exposing), 'ECONNREFUSED')
})

test('a stopped warm cannot revoke the next stream on the TV', async (t) => {
  const warming = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const { methods, node } = worker(t, {
    async at(point) {
      if (point !== 'warm') return
      warming.resolve()
      await resume.promise
    }
  })
  const older = methods.castPlay({ receiverId: 'tv', key: 'film-key' })
  await warming.promise
  await methods.castStop()
  await methods.castPlay({ receiverId: 'tv', streamUrl: await serveFilm(t, 'replacement film') })
  const url = node.playing.replace('192.168.1.25', '127.0.0.1')
  resume.resolve()
  await assert.rejects(older, /replaced/)
  const response = await fetch(url)
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'replacement film')
  assert.deepEqual(
    node.commands.map((cmd) => cmd.action),
    ['load']
  )
})

for (const method of ['castStop', 'castControl']) {
  for (const stage of ['warming', 'playing']) {
    for (const outcome of ['success', 'error']) {
      test(`late ${method} ${outcome} from A leaves B ${stage}`, async (t) => {
        const stopping = Promise.withResolvers()
        const reply = Promise.withResolvers()
        const warming = Promise.withResolvers()
        const resume = Promise.withResolvers()
        const { methods, node } = worker(t, {
          async at(point) {
            if (point === 'stop') {
              stopping.resolve()
              await reply.promise
              if (outcome === 'error') throw new Error('TV refused Stop')
            }
            if (point === 'warm') {
              warming.resolve()
              await resume.promise
            }
          }
        })
        await methods.castPlay({ receiverId: 'tv', streamUrl: 'https://media.example/A' })
        // Replacing A can close its channel before its Stop reply arrives.
        const stopped = Promise.allSettled([methods[method]({ action: 'stop' })])
        await stopping.promise
        const play = methods.castPlay({
          receiverId: 'b',
          ...(stage === 'warming'
            ? { key: 'film-key' }
            : { streamUrl: await serveFilm(t, 'film B') })
        })
        const playback = Promise.allSettled([play])
        if (stage === 'warming') await warming.promise
        else await playback
        reply.resolve()
        await stopped
        resume.resolve()
        const [result] = await playback
        assert.equal(result.status, 'fulfilled', result.reason?.message)
        assert.equal((await methods.castStatus()).session?.receiverId, 'b')
        if (stage === 'warming') assert.match(node.playing, /^peartube:\/\/watch/)
        else {
          const res = await fetch(node.playing.replace('192.168.1.25', '127.0.0.1'))
          assert.equal(res.status, 200)
          assert.equal(await res.text(), 'film B')
        }
      })
    }
  }
}

async function playingRelay(t, at) {
  const { methods, node } = worker(t, { at })
  await methods.castPlay({ receiverId: 'tv', streamUrl: await serveFilm(t, 'film A') })
  const url = node.playing.replace('192.168.1.25', '127.0.0.1')
  assert.equal(await (await fetch(url)).text(), 'film A')
  return { methods, node, url }
}

for (const method of ['castStop', 'castControl']) {
  test(`${method} does not reconnect a TV that drops during Stop`, async (t) => {
    const { methods, node, url } = await playingRelay(t, async (point) => {
      if (point === 'stop') node.conns[0].destroy()
    })
    const [result] = await Promise.allSettled([methods[method]({ action: 'stop' })])
    assert.equal(result.status, method === 'castStop' ? 'fulfilled' : 'rejected')
    assert.equal(node.dials(), 1)
    assert.equal((await methods.castStatus()).session, null)
    assert.equal((await fetch(url)).status, 404)
  })

  for (const stage of ['resolve', 'warm']) {
    test(`${method} retires A's relay when B fails to ${stage}`, async (t) => {
      const stopping = Promise.withResolvers()
      const reply = Promise.withResolvers()
      const { methods, url } = await playingRelay(t, async (point) => {
        if (point === 'stop') {
          stopping.resolve()
          await reply.promise
        }
        if (point === stage) throw new Error('Film unavailable')
      })
      const stop = methods[method]({ action: 'stop' })
      await stopping.promise
      await assert.rejects(
        methods.castPlay({ receiverId: 'b', key: 'film-key' }),
        /Film unavailable/
      )
      reply.resolve()
      await stop
      assert.equal((await fetch(url)).status, 404)
    })
  }
}

test('without Stop a dropped TV recovers its session and relay after B fails', async (t) => {
  const { methods, node, url } = await playingRelay(t, async (point) => {
    if (point === 'resolve') throw new Error('Film unavailable')
  })
  await assert.rejects(methods.castPlay({ receiverId: 'b', key: 'film-key' }), /Film unavailable/)
  node.conns[0].destroy()
  for (let i = 0; i < 100; i++) {
    if (node.commands.length === 2 && (await methods.castStatus()).session) break
    await sleep(10)
  }
  assert.deepEqual(
    node.commands.map((cmd) => cmd.action),
    ['load', 'status']
  )
  assert.equal((await methods.castStatus()).session?.receiverId, 'tv')
  assert.equal(await (await fetch(url)).text(), 'film A')
})

for (const order of ['reply first', 'lookup first']) {
  for (const outcome of ['missing', 'replacement', 'stop']) {
    test(`A awaits Load while B resolves: ${order}, ${outcome}`, async (t) => {
      const loaded = Promise.withResolvers()
      const reply = Promise.withResolvers()
      const looking = Promise.withResolvers()
      const resolve = Promise.withResolvers()
      const { methods, node } = worker(t, {
        async at(point, n) {
          if (point === 'load' && n === 1) {
            loaded.resolve()
            await reply.promise
          }
          if (point === 'resolve') {
            looking.resolve()
            await resolve.promise
            if (outcome === 'missing') throw new Error('Film missing')
          }
        }
      })
      const a = Promise.allSettled([
        methods.castPlay({
          receiverId: 'tv',
          streamUrl: await serveFilm(t, 'film A')
        })
      ])
      await loaded.promise
      const url = node.playing.replace('192.168.1.25', '127.0.0.1')
      const b = Promise.allSettled([methods.castPlay({ receiverId: 'b', key: 'film-key' })])
      await looking.promise
      if (outcome === 'stop') await methods.castStop()
      if (order === 'reply first') {
        reply.resolve()
        await a
      }
      resolve.resolve()
      const [next] = await b
      reply.resolve()
      const [first] = await a
      const winner = outcome === 'missing' ? 'tv' : outcome === 'replacement' ? 'b' : undefined
      assert.equal(next.status, outcome === 'replacement' ? 'fulfilled' : 'rejected')
      assert.equal((await methods.castStatus()).session?.receiverId, winner)
      if (outcome === 'missing') {
        assert.match(next.reason.message, /Film missing/)
        assert.equal(first.status, 'fulfilled')
        const res = await fetch(url)
        assert.equal(res.status, 200)
        assert.equal(await res.text(), 'film A')
      } else {
        assert.equal((await fetch(url)).status, 404)
      }
      if (winner) {
        await methods.castControl({ action: 'pause' })
        assert.equal(node.commands.at(-1).action, 'pause')
        assert.equal(node.commands.at(-1).n, winner === 'tv' ? 1 : 2)
      } else {
        assert.equal(first.status, 'rejected')
        assert.deepEqual(
          node.commands.map((cmd) => cmd.action),
          ['load', 'stop']
        )
      }
    })
  }
}

// Each place a sender opens a channel: `run` starts it, then (for a dropped session) opens the faulted one.
const SITES = {
  pair: { faulted: 1, run: (cast) => cast.pairReceiver({ address: TV, code: 'ABC234' }) },
  cast: {
    faulted: 1,
    run: (cast) => cast.castPlay({ receiverId: 'tv', streamUrl: 'https://media.example/film.mp4' })
  },
  attach: { faulted: 1, run: (cast) => cast.castAttach({ receiverId: 'tv' }) },
  // The TV's link drops under a live session, and the sender takes the remote back on a new channel.
  reattach: {
    faulted: 2,
    run: async (cast, node) => {
      await cast.castAttach({ receiverId: 'tv' })
      node.conns[0].destroy()
    }
  }
}

const FAULTS = [
  'open times out',
  'connect timeout',
  'call fails',
  'stop during open',
  'close during open'
]

// Concurrent, so the open timeouts run side by side.
describe(
  'a cast channel that never becomes a session leaves its peer',
  { concurrency: true },
  () => {
    for (const [site, { faulted, run }] of Object.entries(SITES)) {
      for (const fault of FAULTS) {
        test(`${site} × ${fault} leaves no peer joined`, async (t) => {
          const storage = mkdtempSync(join(tmpdir(), 'peartube-cast-peer-release-'))
          t.after(() => rmSync(storage, { recursive: true, force: true }))
          writeFileSync(
            join(storage, 'cast-receivers.json'),
            JSON.stringify([{ id: 'tv', name: 'TV', publicKey: TV, token: 't' }])
          )
          const cast = createCastController({ storage, getNode: () => node })
          t.after(() => cast.close())
          // The TV's answer on the faulted channel: a refusal, or a stop or close of the sender before it answers.
          const answer = async (n, reply) => {
            if (n === faulted && fault === 'call fails') throw new Error('No')
            if (n === faulted && fault === 'stop during open')
              await cast.castStop({ stopPlayback: false })
            if (n === faulted && fault === 'close during open') await cast.close()
            return reply()
          }
          const node = fakeNode(t, { fault, faulted, answer })

          await run(cast, node).catch(() => {})
          // A reattach runs on its own once the link drops: wait for its dial, then for the peer to be left.
          for (let i = 0; i < 750 && (node.dials() < faulted || node.joined() > 0); i++)
            await sleep(20)
          await sleep(100)
          assert.equal(node.dials(), faulted, `${site} × ${fault}: the faulted channel was opened`)
          assert.equal(node.joined(), 0, `${site} × ${fault}: the receiver's peer is still joined`)
        })
      }
    }
  }
)

// Each wait of a cast, an attach and a reattach, and how to reach the faulted channel past it. A stop at any of them
// must keep the TV from getting a command: no load starts playback on a TV the user already stopped.
const STOP_SITES = {
  cast: {
    faulted: 1,
    points: ['ensure node', 'resolve', 'warm', 'connect', 'open', 'subscribe'],
    run: (cast) => cast.castPlay({ receiverId: 'tv', key: 'film-key' })
  },
  attach: {
    faulted: 1,
    points: ['ensure node', 'connect', 'open', 'subscribe'],
    run: (cast) => cast.castAttach({ receiverId: 'tv' })
  },
  reattach: {
    faulted: 2,
    points: ['connect', 'open', 'subscribe'],
    run: async (cast, node) => {
      await cast.castAttach({ receiverId: 'tv' })
      node.conns[0].destroy()
    }
  }
}

describe('a stop during an open sends the TV no command', { concurrency: true }, () => {
  for (const [site, { faulted, points, run }] of Object.entries(STOP_SITES)) {
    for (const point of points) {
      test(`${site} × stop during ${point}`, async (t) => {
        const storage = mkdtempSync(join(tmpdir(), 'peartube-cast-stop-'))
        t.after(() => rmSync(storage, { recursive: true, force: true }))
        writeFileSync(
          join(storage, 'cast-receivers.json'),
          JSON.stringify([{ id: 'tv', name: 'TV', publicKey: TV, token: 't' }])
        )
        let started = false
        let stopped = false
        const cast = createCastController({
          storage,
          getNode: () => (started ? node : null),
          ensureNode: async () => {
            await at('ensure node', faulted)
            started = true
            return node
          }
        })
        t.after(() => cast.close())
        const at = async (where, n) => {
          if (where !== point || n !== faulted || stopped) return
          stopped = true
          await cast.castStop()
        }
        const node = fakeNode(t, { faulted, at })
        // A reattach needs a node that already runs.
        if (site === 'reattach') started = true

        await run(cast, node).catch(() => {})
        for (let i = 0; i < 150 && !stopped; i++) await sleep(20)
        await sleep(300)
        assert.ok(stopped, `${site}: the stop came during ${point}`)
        assert.deepEqual(
          node.commands.filter((c) => c.n === faulted),
          [],
          `${site} × stop during ${point}: the TV got a command after the stop`
        )
        assert.equal(cast.status().session, null, `${site} × stop during ${point}: a session plays`)
      })
    }
  }
})
