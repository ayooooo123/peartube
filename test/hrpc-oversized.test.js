// One message over bare-rpc's limit must not silence the engine: that message fails, the next ones are answered.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import b4a from 'b4a'
import messages from 'bare-rpc/messages'
import c from 'compact-encoding'
import { Duplex } from 'streamx'
import { logger } from '#logger'
import HRPC from '../spec/ipc-hrpc/index.js'
import * as hrpcServer from '../worklet/hrpc-server.js'

const LIMIT = 16 * 1024 * 1024 // a whole frame, its 4 length bytes included
const REQUEST = 1
const RESPONSE = 2
const STREAM = 3

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const soon = (promise, what) => {
  let timer = null
  const late = new Promise((_resolve, reject) => {
    const none = new assert.AssertionError({ message: `no answer: ${what}` })
    timer = setTimeout(() => reject(none), 3000)
  })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

// Same numbers on every run.
function randomizer(seed) {
  let s = seed
  return (n) => {
    s = (Math.imul(s ^ (s >>> 15), 2246822519) + 0x6d2b79f5) >>> 0
    return ((s ^ (s >>> 13)) >>> 0) % n
  }
}

// The app's HRPC client and the bridge over one in-memory pipe. `cut` splits what the app writes, `closeMs` is how long
// the channel takes to close. `ran` has one entry for each `size` command that ran, `replies` what the app was sent.
function open(t, { cut = (buf) => [buf], media = null, closeMs = 0 } = {}) {
  const logs = []
  const ran = []
  const replies = []
  t.mock.method(logger, 'event', (...line) => logs.push(line))
  const sent = []
  const app = new Duplex({
    write(chunk, cb) {
      sent.push(chunk.byteLength)
      for (const piece of cut(chunk)) channel.push(piece)
      cb(null)
    }
  })
  const channel = new Duplex({
    write(chunk, cb) {
      replies.push(chunk)
      app.push(chunk)
      cb(null)
    },
    destroy(cb) {
      if (closeMs > 0) setTimeout(cb, closeMs)
      else cb(null)
    }
  })
  app.on('error', () => {})
  channel.on('close', () => app.destroy())
  const bridge = hrpcServer.createProtocolBridge(channel, {
    workerMethods: {
      size: ({ p }) => {
        ran.push(p.length)
        return p.length
      }
    },
    getPeerCommands: () => null,
    getMediaSessions: () => media
  })
  const client = new HRPC(app)
  const size = async (n) => {
    const paramsJson = `{"p":"${'a'.repeat(n)}"}`
    return JSON.parse((await client.controlCall({ method: 'size', paramsJson })).resultJson)
  }
  t.after(() => {
    channel.destroy()
    app.destroy()
  })
  return { app, bridge, channel, client, logs, ran, replies, sent, size }
}

// The text length that makes one `size` request exactly `frame` bytes long.
async function textFor(link, frame) {
  link.sent.length = 0
  await soon(link.size(100_000), 'the call that measures the frame')
  return 100_000 + frame - link.sent.reduce((a, b) => a + b, 0)
}

const tooLarge = (err) => err.code === 'MESSAGE_TOO_LARGE' && /too large/i.test(err.message)
const logLine = (bytes, closed) => [
  'error',
  'rpc',
  'message from the app is too large',
  { bytes, closed }
]

test('an oversized request fails with an error and the next call is answered', async (t) => {
  const link = open(t)
  assert.equal(await soon(link.size(5), 'a call before'), 5)
  link.sent.length = 0
  await assert.rejects(soon(link.size(17 * 1024 * 1024), 'the oversized call'), tooLarge)
  const bytes = link.sent.reduce((a, b) => a + b, 0)
  assert.equal(await soon(link.size(6), 'a call after'), 6)
  assert.equal(link.channel.destroyed, false)
  assert.deepEqual(link.logs, [logLine(bytes, false)], 'the size, and no method or data')
})

test('a request of exactly the limit is answered, one byte more is refused', async (t) => {
  const link = open(t)
  const text = await textFor(link, LIMIT)
  link.sent.length = 0
  assert.equal(await soon(link.size(text), 'a request of exactly the limit'), text)
  assert.equal(
    link.sent.reduce((a, b) => a + b, 0),
    LIMIT
  )
  await assert.rejects(soon(link.size(text + 1), 'one byte more'), tooLarge)
  assert.equal(await soon(link.size(1), 'a call after'), 1)
})

test("the bridge's limit is bare-rpc's own limit", async () => {
  assert.equal(hrpcServer.MAX_FRAME_BYTES, LIMIT)
  for (const [over, destroyed] of [
    [0, false],
    [1, true]
  ]) {
    const pipe = new Duplex()
    pipe.on('error', () => {})
    hrpcServer.attachHrpcServer(pipe, {})
    const length = b4a.alloc(4)
    b4a.writeUInt32LE(length, hrpcServer.MAX_FRAME_BYTES - 4 + over, 0)
    pipe.push(length)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(pipe.destroyed, destroyed, `${over} bytes over`)
    pipe.destroy()
  }
})

test('two oversized requests in a row, and an oversized stream request, each get their error', async (t) => {
  const link = open(t)
  await soon(link.size(1), 'a call before')
  const big = 'a'.repeat(LIMIT)
  const stream = link.client.controlStream({ method: 'x', paramsJson: big })
  const failed = new Promise((resolve) => stream.on('error', resolve))
  const answers = await soon(
    Promise.allSettled([link.size(LIMIT), link.size(LIMIT + 9), link.size(7)]),
    'two oversized calls and a normal one'
  )
  assert.deepEqual(
    answers.map((a) => a.status),
    ['rejected', 'rejected', 'fulfilled']
  )
  assert.ok(tooLarge(answers[0].reason) && tooLarge(answers[1].reason))
  assert.ok(tooLarge(await soon(failed, 'the oversized stream request')))
})

test('an oversized request cut at each byte of its header, or into many chunks', async (t) => {
  let at = 0
  const link = open(t, {
    cut: (buf) => {
      if (at === 0) return [buf]
      if (at > 0) return [buf.subarray(0, at), buf.subarray(at)].filter((b) => b.byteLength > 0)
      const out = []
      const step = -at
      for (let i = 0; i < buf.byteLength; i += step) out.push(buf.subarray(i, i + step))
      return out
    }
  })
  await soon(link.size(1), 'a call before')
  for (at of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, -65_521]) {
    await assert.rejects(soon(link.size(LIMIT), `oversized, cut ${at}`), tooLarge)
    assert.equal(await soon(link.size(3), `a call after, cut ${at}`), 3)
  }
  at = -1
  assert.equal(await soon(link.size(300), 'a normal call, byte by byte'), 300)
})

test('a media stream stays byte-equal while oversized requests are dropped', async (t) => {
  const random = randomizer(7)
  const film = b4a.alloc(6 * 1024 * 1024)
  for (let i = 0; i < film.byteLength; i++) film[i] = random(256)
  const media = {
    async readStream(_req, write) {
      for (let i = 0; i < film.byteLength; i += 61_440) {
        await write(film.subarray(i, i + 61_440))
        await new Promise((resolve) => setImmediate(resolve))
      }
    }
  }
  const link = open(t, { media })
  await soon(link.size(1), 'a call before')
  const got = []
  const stream = link.client.mediaRead({ handle: 1, offset: 0, length: film.byteLength })
  stream.on('data', (chunk) => got.push(chunk))
  const done = new Promise((resolve, reject) => stream.on('end', resolve).on('error', reject))
  for (let i = 0; i < 3; i++) {
    await assert.rejects(soon(link.size(LIMIT), 'oversized during media'), tooLarge)
  }
  await soon(done, 'the end of the media stream')
  assert.equal(sha256(b4a.concat(got)), sha256(film))
})

// The first 14 bytes of a frame: its length, then `body` and zeros.
function start(frameBytes, ...body) {
  const head = b4a.alloc(14)
  head.set(body, 4)
  b4a.writeUInt32LE(head, frameBytes - 4, 0)
  return head
}

test('the channel can close in the middle of a dropped message', async (t) => {
  const link = open(t)
  await soon(link.size(1), 'a call before')
  link.channel.push(start(LIMIT + 1, REQUEST, 9, 0, 0))
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(link.logs.length, 1)
  link.channel.destroy()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(link.logs.length, 1, 'a normal close adds no line')
})

test('an oversized event is dropped, with a log line and no answer', async (t) => {
  const link = open(t)
  await soon(link.size(1), 'a call before')
  link.channel.push(start(LIMIT + 1, REQUEST, 0, 0, 0))
  for (let left = LIMIT + 1 - 14; left > 0; left -= 1 << 20) {
    link.channel.push(b4a.alloc(Math.min(left, 1 << 20)))
  }
  assert.equal(await soon(link.size(2), 'a call after'), 2)
  assert.deepEqual(link.logs, [logLine(LIMIT + 1, false)])
})

// A nine-byte id, the longest there is.
const longId = (id) => {
  const nine = b4a.alloc(9, 0xff)
  nine.writeBigUInt64LE(id, 1)
  return nine
}

test('an oversized request with the longest id gets its answer', async (t) => {
  const link = open(t)
  await soon(link.size(1), 'a call before')
  link.replies.length = 0
  link.channel.push(start(LIMIT + 1, REQUEST, ...longId(2n ** 53n - 1n)))
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(link.replies.length, 1)
  const reply = c.decode(messages.message, link.replies[0])
  assert.deepEqual(
    [reply.type, reply.id, reply.error?.code],
    [RESPONSE, 2 ** 53 - 1, 'MESSAGE_TOO_LARGE']
  )
  assert.equal(link.channel.destroyed, false)
})

test('nothing after a message that closes the channel runs, however slowly it closes', async (t) => {
  let held = null // the client writes one call in two pieces
  const link = open(t, { closeMs: 100, cut: (buf) => (held ? (held.push(buf), []) : [buf]) })
  await soon(link.size(1), 'a call before')
  held = []
  link.size(2).catch(() => {})
  await new Promise((resolve) => setTimeout(resolve, 20))
  const fatal = b4a.alloc(LIMIT + 1)
  fatal.set(start(LIMIT + 1, STREAM, 9, 0, 0))
  link.channel.push(b4a.concat([fatal, ...held]))
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(link.channel.destroyed, false, 'still closing')
  assert.deepEqual(link.ran, [1])
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(link.channel.destroyed, true)
  assert.deepEqual(link.ran, [1])
  assert.deepEqual(link.logs, [logLine(LIMIT + 1, true)])
})

test('after a refusal that closes, later chunks pass nothing and are not refused again', () => {
  assert.equal(typeof hrpcServer.createFrameGuard, 'function')
  const out = []
  let refused = 0
  const guard = hrpcServer.createFrameGuard(
    (buf) => out.push(buf),
    () => {
      refused++
      return false
    }
  )
  const fatal = b4a.alloc(LIMIT + 1)
  fatal.set(start(LIMIT + 1, STREAM, 9))
  for (const chunk of [fatal, start(14), fatal]) guard(chunk)
  assert.deepEqual([out.length, refused], [0, 1])
})

test('an oversized request with an id that bare-rpc does not accept closes the channel, with a log line', async (t) => {
  const link = open(t)
  await soon(link.size(1), 'a call before')
  const head = start(LIMIT + 1, REQUEST, ...longId(2n ** 53n))
  assert.doesNotThrow(() => link.channel.emit('data', head))
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(link.channel.destroyed, true)
  assert.deepEqual(link.logs, [logLine(LIMIT + 1, true)])
})

test('an oversized message that nobody can be told about closes the channel, with a log line', async (t) => {
  for (const [name, head] of [
    ['an unknown type', start(LIMIT + 1, 0x7b, 9, 0, 0)],
    ['a piece of a stream', start(LIMIT + 1, STREAM, 9, 0, 0)],
    ['an answer', start(LIMIT + 1, RESPONSE, 9, 0, 0)],
    ['a nonsense length', start(0xffffffff, REQUEST, 9, 0, 0)],
    ['only the 4 bytes of a nonsense length', start(256 * 1024 * 1024 + 1).subarray(0, 4)]
  ]) {
    const link = open(t)
    await soon(link.size(1), `a call before ${name}`)
    link.logs.length = 0
    link.channel.push(head)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(link.channel.destroyed, true, name)
    assert.deepEqual(link.logs, [logLine(b4a.readUInt32LE(head, 0) + 4, true)], name)
    t.mock.restoreAll()
  }
})

test('the RPC pipe closing by itself while the channel is open leaves a log line', async (t) => {
  const link = open(t)
  await soon(link.size(1), 'a call before')
  link.channel.push(start(14, 9, 9, 9, 9)) // small, but not a message that bare-rpc knows
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(link.logs.length, 1)
})

test('the app ending the channel leaves no log line', async (t) => {
  const link = open(t)
  await soon(link.size(1), 'a call before')
  link.channel.push(null)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(link.logs, [])
})

test('normal frames of any size, cut anywhere, pass byte for byte and uncopied', () => {
  assert.equal(typeof hrpcServer.createFrameGuard, 'function')
  const random = randomizer(1)
  let whole = 0
  for (let round = 0; round < 300; round++) {
    const frames = []
    for (let i = 1 + random(12); i > 0; i--) {
      const frame = b4a.alloc(4 + random(random(3) ? 40 : 70_000))
      for (let j = 4; j < frame.byteLength; j += 7) frame[j] = random(256)
      b4a.writeUInt32LE(frame, frame.byteLength - 4, 0)
      frames.push(frame)
    }
    const all = b4a.concat(frames)
    const out = []
    const guard = hrpcServer.createFrameGuard(
      (buf) => out.push(buf),
      () => assert.fail('nothing here is oversized')
    )
    for (let i = 0; i < all.byteLength;) {
      const piece = all.subarray(i, i + 1 + random(random(2) ? 9 : 90_000))
      i += piece.byteLength
      const before = out.length
      guard(piece)
      if (out.length === before + 1 && out[before] === piece) whole++
    }
    assert.ok(b4a.equals(b4a.concat(out), all), `round ${round}`)
  }
  assert.ok(whole > 300, 'whole chunks go through as the same buffer')
})

test('normal frames before, between and after oversized ones in the same chunks all arrive', () => {
  const random = randomizer(3)
  const normal = (n) => {
    const frame = b4a.alloc(4 + n, n)
    b4a.writeUInt32LE(frame, n, 0)
    return frame
  }
  assert.equal(typeof hrpcServer.createFrameGuard, 'function')
  const oversized = (id) => {
    const frame = b4a.alloc(LIMIT + id)
    b4a.writeUInt32LE(frame, LIMIT + id - 4, 0)
    frame.set([REQUEST, id], 4)
    return frame
  }
  const good = [normal(40), normal(0), normal(3), normal(90)]
  const all = b4a.concat([
    good[0],
    oversized(1),
    good[1],
    good[2],
    oversized(2),
    oversized(3),
    good[3]
  ])
  for (let round = 0; round < 40; round++) {
    const out = []
    const refused = []
    const guard = hrpcServer.createFrameGuard(
      (buf) => out.push(buf),
      (bytes, head) => refused.push([bytes - LIMIT, head[5]])
    )
    for (let i = 0; i < all.byteLength;) {
      const step = round === 0 ? all.byteLength : 1 + random(random(2) ? LIMIT : 300_000)
      guard(all.subarray(i, i + step))
      i += step
    }
    assert.ok(b4a.equals(b4a.concat(out), b4a.concat(good)), `round ${round}`)
    assert.deepEqual(refused, [
      [1, 1],
      [2, 2],
      [3, 3]
    ])
  }
})

test('NDJSON mode has no such limit and does not change', async (t) => {
  t.mock.method(logger, 'event', () => {})
  const replies = []
  const channel = new Duplex({
    write(chunk, cb) {
      replies.push(JSON.parse(b4a.toString(chunk)))
      cb(null)
    }
  })
  hrpcServer.createProtocolBridge(channel, { workerMethods: { size: ({ p }) => p.length } })
  for (const n of [LIMIT + 5, 3]) {
    channel.push(
      b4a.from(JSON.stringify({ id: n, method: 'size', params: { p: 'a'.repeat(n) } }) + '\n')
    )
  }
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.deepEqual(replies, [
    { id: LIMIT + 5, result: LIMIT + 5 },
    { id: 3, result: 3 }
  ])
  channel.destroy()
})
