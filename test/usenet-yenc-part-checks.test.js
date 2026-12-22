// A Usenet part must prove itself whole before any of its bytes are served: the decoded length must
// equal its yEnc span, and its pcrc32 (crc32 on a single-part article) must match when present.
// yEnc lines carry no offsets, so a duplicated, missing or damaged line would otherwise serve wrong
// bytes with no error. Inputs mirror the peartube-native tests in src/external/usenet.rs.
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import test from 'node:test'
import b4a from 'b4a'
import { readNntpStreamRange } from '../src/external/usenet.js'

const yencLine = (text) =>
  b4a.toString(b4a.from([...text].map((c) => (c.charCodeAt(0) + 42) & 0xff)), 'latin1')

// One 40-byte part posted as the 10-byte lines of `lines`, so a test can drop or repeat a line.
function partOfLines(lines, pcrc32 = null) {
  const crc = pcrc32 ? ` pcrc32=${pcrc32}` : ''
  return [
    '=ybegin part=1 line=10 size=40 name=test.bin',
    '=ypart begin=1 end=40',
    ...lines.map(yencLine),
    `=yend size=40 part=1${crc}`
  ]
}

// A single-part article: no `=ypart`, its span is the `size` on `=ybegin`.
function singlePart(lines, size, crc32 = null) {
  const crc = crc32 ? ` crc32=${crc32}` : ''
  return [
    `=ybegin line=10 size=${size} name=test.bin`,
    ...lines.map(yencLine),
    `=yend size=${size}${crc}`
  ]
}

// CRC32 of `0123456789abcdefghijABCDEFGHIJKLMNOPQRST`.
const GOOD_PCRC32 = '6690472f'
const ALL_LINES = ['0123456789', 'abcdefghij', 'ABCDEFGHIJ', 'KLMNOPQRST']

// A loopback NNTP server that answers BODY <id> with the given article lines.
async function nntpMock(t, articles) {
  const server = createServer((sock) => {
    sock.setEncoding('latin1')
    sock.write('200 Mock NNTP Ready\r\n')
    let buf = ''
    sock.on('data', (chunk) => {
      buf += chunk
      let idx
      while ((idx = buf.indexOf('\r\n')) !== -1) {
        const cmd = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        const body = /^BODY <(.+)>$/.exec(cmd)
        if (body && articles[body[1]]) {
          const lines = articles[body[1]].map((l) => (l.startsWith('.') ? '.' + l : l))
          sock.write(b4a.from(['222 0 body', ...lines, '.', ''].join('\r\n'), 'latin1'))
        } else if (body) sock.write('430 No such article\r\n')
        else if (cmd === 'QUIT') sock.end('205 Bye\r\n')
      }
    })
    sock.on('error', () => {})
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const ids = Object.keys(articles)
  return {
    server: { host: '127.0.0.1', port: server.address().port, tls: false },
    file: {
      subject: 'test',
      filename: 'test.mkv',
      segments: ids.map((messageId, i) => ({ messageId, number: i + 1, bytes: 400 })),
      totalBytes: 400 * ids.length
    }
  }
}

const read = (resolved, start, end) =>
  readNntpStreamRange(resolved, start, end, { timeoutMs: 3000 })
const text = (bytes) => b4a.toString(bytes, 'latin1')

test('a complete part with no checksum serves every byte of the range', async (t) => {
  const resolved = await nntpMock(t, { seg0: partOfLines(ALL_LINES) })
  assert.equal(text(await read(resolved, 5, 34)), '56789abcdefghijABCDEFGHIJKLMNO')
})

test('a part with a duplicated line serves no bytes', async (t) => {
  // Line 2 is posted twice: line 2 sits where line 3 belongs, and the part runs 10 bytes over.
  const lines = ['0123456789', 'abcdefghij', 'abcdefghij', 'ABCDEFGHIJ', 'KLMNOPQRST']
  const resolved = await nntpMock(t, { seg0: partOfLines(lines) })
  await assert.rejects(read(resolved, 0, 39), /exceeds its yEnc span/)
})

test('a short part of several lines serves no bytes', async (t) => {
  const resolved = await nntpMock(t, { seg0: partOfLines(['0123456789', 'abcdefghij']) })
  await assert.rejects(read(resolved, 0, 39), /shorter than its =ypart span/)
})

test('a part missing a middle line serves no shifted bytes', async (t) => {
  const resolved = await nntpMock(t, {
    seg0: partOfLines(['0123456789', 'ABCDEFGHIJ', 'KLMNOPQRST'])
  })
  await assert.rejects(read(resolved, 0, 39), /shorter than its =ypart span/)
})

test('a damaged part of the right length fails its pcrc32 and serves no bytes', async (t) => {
  // Line 2 is posted twice and line 4 is missing: only the CRC shows the bytes are wrong.
  const lines = ['0123456789', 'abcdefghij', 'abcdefghij', 'ABCDEFGHIJ']
  const resolved = await nntpMock(t, { seg0: partOfLines(lines, GOOD_PCRC32) })
  await assert.rejects(read(resolved, 0, 39), /fails its yEnc CRC/)
})

test('a part passing its pcrc32 serves every byte, whatever the hex case', async (t) => {
  const resolved = await nntpMock(t, { seg0: partOfLines(ALL_LINES, GOOD_PCRC32.toUpperCase()) })
  assert.equal(text(await read(resolved, 0, 39)), '0123456789abcdefghijABCDEFGHIJKLMNOPQRST')
})

test('a damaged part before a good one fails the whole range', async (t) => {
  const resolved = await nntpMock(t, {
    seg0: partOfLines(['0123456789', 'abcdefghij', 'abcdefghij', 'ABCDEFGHIJ', 'KLMNOPQRST']),
    seg1: [
      '=ybegin part=2 line=10 size=80 name=test.bin',
      '=ypart begin=41 end=80',
      ...ALL_LINES.map(yencLine),
      '=yend size=40 part=2'
    ]
  })
  await assert.rejects(read(resolved, 0, 79), /exceeds its yEnc span/)
})

test('a single-part article checks its crc32 and its size', async (t) => {
  const resolved = await nntpMock(t, {
    good: singlePart(ALL_LINES, 40, GOOD_PCRC32),
    badCrc: singlePart(['0123456789', 'abcdefghij', 'abcdefghij', 'ABCDEFGHIJ'], 40, GOOD_PCRC32),
    short: singlePart(['0123456789'], 20)
  })
  const one = (id) => ({
    ...resolved,
    file: { ...resolved.file, segments: [{ messageId: id, number: 1, bytes: 400 }] }
  })
  assert.equal(text(await read(one('good'), 5, 14)), '56789abcde')
  await assert.rejects(read(one('badCrc'), 0, 39), /fails its yEnc CRC/)
  await assert.rejects(read(one('short'), 0, 19), /shorter than its =ypart span/)
})

test('an article with no yEnc header serves no bytes', async (t) => {
  const resolved = await nntpMock(t, { seg0: ['plain text, not yEnc'] })
  await assert.rejects(read(resolved, 0, 9), /Missing yEnc header/)
})
