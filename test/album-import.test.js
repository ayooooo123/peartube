import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseTags, albumKey } from '../src/tags.js'
import { sleep } from './helpers/common.mjs'
import { buildTestFlac as flac, startBareRelay } from './helpers/relay.mjs'

function mp3({ frames = {}, txxx = {}, version = 4 }) {
  const mkFrame = (id, body) => {
    const h = Buffer.alloc(10)
    h.write(id, 0, 'latin1')
    if (version === 4) {
      const n = body.length
      h[4] = (n >> 21) & 0x7f
      h[5] = (n >> 14) & 0x7f
      h[6] = (n >> 7) & 0x7f
      h[7] = n & 0x7f
    } else {
      h.writeUInt32BE(body.length, 4)
    }
    return Buffer.concat([h, body])
  }
  const parts = [
    ...Object.entries(frames).map(([id, value]) =>
      mkFrame(id, Buffer.concat([Buffer.from([3]), Buffer.from(value, 'utf8')]))
    ),
    ...Object.entries(txxx).map(([desc, value]) =>
      mkFrame(
        'TXXX',
        Buffer.concat([
          Buffer.from([3]),
          Buffer.from(desc, 'utf8'),
          Buffer.from([0]),
          Buffer.from(value, 'utf8')
        ])
      )
    )
  ]
  const framesBuf = Buffer.concat(parts)
  const header = Buffer.alloc(10)
  header.write('ID3', 0, 'latin1')
  header[3] = version
  const n = framesBuf.length
  header[6] = (n >> 21) & 0x7f
  header[7] = (n >> 14) & 0x7f
  header[8] = (n >> 7) & 0x7f
  header[9] = n & 0x7f
  return Buffer.concat([
    header,
    framesBuf,
    Buffer.alloc(1024, 0x22),
    Buffer.from([0xff, 0xfb, 0x90, 0x00])
  ])
}

function opus(tags) {
  const page = (seq, packet) => {
    const lacing = []
    for (let left = packet.length; ; left -= 255) {
      lacing.push(Math.min(left, 255))
      if (left < 255) break
    }
    const h = Buffer.alloc(27)
    h.write('OggS', 0, 'latin1')
    h[5] = seq === 0 ? 2 : 0
    h.writeUInt32LE(1, 14)
    h.writeUInt32LE(seq, 18)
    h[26] = lacing.length
    return Buffer.concat([h, Buffer.from(lacing), packet])
  }
  const head = Buffer.concat([
    Buffer.from('OpusHead', 'latin1'),
    Buffer.from([1, 2, 0x38, 0x01, 0x80, 0xbb, 0, 0, 0, 0, 0])
  ])
  const comment = flac({ ...tags, COMMENT: 'x'.repeat(700) }).subarray(8, -4096)
  return Buffer.concat([
    page(0, head),
    page(1, Buffer.concat([Buffer.from('OpusTags', 'latin1'), comment])),
    Buffer.alloc(2048, 0x33)
  ])
}

function mpegFrame(header, sideInfo, frames) {
  const xing = frames
    ? Buffer.concat([Buffer.from('Xing', 'latin1'), Buffer.from([0, 0, 0, 1]), Buffer.alloc(4)])
    : Buffer.alloc(0)
  if (frames) xing.writeUInt32BE(frames, 8)
  return Buffer.concat([Buffer.from(header), Buffer.alloc(sideInfo), xing, Buffer.alloc(2048)])
}

test('a FLAC with Vorbis comments names its release, disc and track', () => {
  const tags = parseTags(
    flac({
      ALBUM: 'Blue Train',
      ALBUMARTIST: 'John Coltrane',
      TITLE: "Moment's Notice",
      DATE: '1958',
      DISCNUMBER: '1',
      TRACKNUMBER: '3',
      MUSICBRAINZ_ALBUMID: '0123456789abcdef0123456789abcdef'
    })
  )
  assert.equal(tags.container, 'flac')
  assert.equal(tags.album, 'Blue Train')
  assert.equal(tags.albumArtist, 'John Coltrane')
  assert.equal(tags.title, "Moment's Notice")
  assert.equal(tags.year, 1958)
  assert.equal(tags.disc, 1)
  assert.equal(tags.track, 3)
  assert.equal(tags.mbid, '0123456789abcdef0123456789abcdef')
})

test('ID3v2.4 reads synchsafe size, and both taggers spellings of the release id', () => {
  const ffmpeg = parseTags(
    mp3({
      frames: {
        TALB: 'Kid A',
        TPE2: 'Radiohead',
        TIT2: 'Everything In Its Right Place',
        TDRC: '2000',
        TRCK: '1/10',
        TPOS: '1/1'
      },
      txxx: { MUSICBRAINZ_ALBUMID: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }
    })
  )
  assert.equal(ffmpeg.album, 'Kid A')
  assert.equal(ffmpeg.track, 1)
  assert.equal(ffmpeg.disc, 1)
  assert.equal(ffmpeg.mbid, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')

  const picard = parseTags(
    mp3({
      frames: { TALB: 'Kid A' },
      txxx: { 'MusicBrainz Album Id': 'b0b1c2d3-1111-2222-3333-444455556666' }
    })
  )
  assert.equal(picard.mbid, 'b0b1c2d3111122223333444455556666')
})

test('ID3v2.3 reads a plain frame size, not a synchsafe one', () => {
  const tags = parseTags(
    mp3({ version: 3, frames: { TALB: 'OK Computer', TPE1: 'Radiohead', TYER: '1997', TRCK: '3' } })
  )
  assert.equal(tags.album, 'OK Computer')
  assert.equal(tags.artist, 'Radiohead')
  assert.equal(tags.year, 1997)
  assert.equal(tags.track, 3)
})

test('a truncated tag never throws and never loops', () => {
  const full = flac({ ALBUM: 'Half', TRACKNUMBER: '1' })
  for (let cut = 0; cut < full.length; cut += 7) {
    assert.doesNotThrow(() => parseTags(full.subarray(0, cut)), `cut ${cut}`)
  }
  const id3 = mp3({ frames: { TALB: 'Half' } })
  for (let cut = 0; cut < id3.length; cut += 11) {
    assert.doesNotThrow(() => parseTags(id3.subarray(0, cut)), `cut ${cut}`)
  }
})

test('the same album folds to one key however it is typed', () => {
  assert.equal(
    albumKey({ albumArtist: 'Sigur Rós', album: 'Ágætis byrjun', year: 1999 }),
    albumKey({ albumArtist: 'sigur ros', album: 'Agætis Byrjun!', year: 1999 })
  )
  assert.notEqual(
    albumKey({ albumArtist: 'A', album: 'Same Name', year: 1999 }),
    albumKey({ albumArtist: 'A', album: 'Same Name', year: 2009 })
  )
})

test('a folder becomes one album through a relay', { timeout: 240_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-album-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storage = join(dir, 'storage')
  const watch = join(dir, 'staging')
  const albumDir = join(watch, 'John Coltrane - Blue Train (1958)')
  mkdirSync(albumDir, { recursive: true })
  mkdirSync(storage, { recursive: true })

  writeFileSync(
    join(albumDir, '01 - Blue Train.flac'),
    flac({
      ALBUM: 'Blue Train',
      ALBUMARTIST: 'John Coltrane',
      TITLE: 'Blue Train',
      DATE: '1958',
      DISCNUMBER: '1',
      TRACKNUMBER: '1',
      MUSICBRAINZ_ALBUMID: '0123456789abcdef0123456789abcdef'
    })
  )
  writeFileSync(
    join(albumDir, "02 - Moment's Notice.flac"),
    flac({
      ALBUM: 'Blue Train',
      ALBUMARTIST: 'John Coltrane',
      TITLE: "Moment's Notice",
      DATE: '1958',
      DISCNUMBER: '1',
      TRACKNUMBER: '2',
      MUSICBRAINZ_ALBUMID: '0123456789abcdef0123456789abcdef'
    })
  )
  writeFileSync(join(albumDir, '03.flac'), flac({}))
  const noNumDir = join(watch, 'NoNum')
  mkdirSync(noNumDir)
  for (const name of ['Intro', 'Outro']) {
    writeFileSync(
      join(noNumDir, `${name}.flac`),
      flac({ ALBUM: 'No Numbers', ARTIST: 'B', TITLE: name })
    )
  }
  const discogsDir = join(watch, 'Discogs')
  mkdirSync(discogsDir)
  const discogsTrack = (n) =>
    flac({
      ALBUM: 'D',
      ALBUMARTIST: 'A',
      TITLE: `T${n}`,
      TRACKNUMBER: String(n),
      DISCOGS_RELEASE_ID: '12345'
    })
  for (const n of [1, 2]) writeFileSync(join(discogsDir, `0${n} - T${n}.flac`), discogsTrack(n))
  const opusDir = join(watch, 'Opus')
  mkdirSync(opusDir)
  for (const n of [1, 2]) {
    writeFileSync(
      join(opusDir, `track${n}.opus`),
      opus({ ALBUM: 'Opus Album', ARTIST: 'C', TITLE: `O${n}`, TRACKNUMBER: String(n) })
    )
  }
  const mpegDir = join(watch, 'Mpeg')
  mkdirSync(mpegDir)
  const tagged = (n) =>
    mp3({ frames: { TALB: 'Mpeg Album', TPE1: 'E', TIT2: `M${n}`, TRCK: String(n) } }).subarray(
      0,
      -4
    )
  writeFileSync(
    join(mpegDir, '1.mp3'),
    Buffer.concat([tagged(1), mpegFrame([0xff, 0xfb, 0x90, 0x00], 32, 1000)])
  )
  writeFileSync(
    join(mpegDir, '2.mp3'),
    Buffer.concat([tagged(2), mpegFrame([0xff, 0xf3, 0x80, 0xc0], 9, 500)])
  )
  writeFileSync(
    join(mpegDir, '3.mp3'),
    Buffer.concat([tagged(3), mpegFrame([0xff, 0xfd, 0x90, 0x00], 0, 0)])
  )

  const relay = await startBareRelay(t, {
    storage,
    useTestnet: false,
    keepProcessEnv: true,
    waitReady: true,
    extraEnv: {
      PEARTUBE_WATCH_DIR: watch,
      PEARTUBE_LAN_HOST: '127.0.0.1',
      PEARTUBE_API_TOKEN: ''
    }
  })
  const { port, errors } = relay

  let rows = []
  for (let i = 0; i < 120; i++) {
    const res = await fetch(`http://127.0.0.1:${port}/v1/entries`).catch(() => null)
    if (res?.ok) {
      rows = (await res.json()).results || []
      if (rows.length >= 12) break
    }
    await sleep(1000)
  }
  assert.equal(
    rows.length,
    12,
    `expected every folder's tracks, got ${rows.length}: ${errors.slice(-3).join(' ')}`
  )
  const opusRows = rows.filter((r) => r.title === 'C · Opus Album')
  assert.deepEqual(opusRows.map((r) => r.music?.title).sort(), ['O1', 'O2'], 'Opus tags are read')
  assert.equal(new Set(opusRows.map((r) => r.seriesKey)).size, 1, 'one Opus album')

  const audioOf = async (r) => {
    for (let i = 0; i < 10; i++) {
      const info = await (
        await fetch(`http://127.0.0.1:${port}/v1/entries/info?key=${encodeURIComponent(r.key)}`)
      ).json()
      if (info.media) {
        return {
          codec: info.media.audio[0]?.codec,
          rate: info.media.audio[0]?.rate,
          channels: info.media.audio[0]?.channels,
          duration: info.media.duration && Math.round(info.media.duration * 1000) / 1000
        }
      }
      await sleep(500)
    }
    return null
  }
  const mpeg = Object.fromEntries(
    await Promise.all(
      rows
        .filter((r) => r.title === 'E · Mpeg Album')
        .map(async (r) => [r.music?.title, await audioOf(r)])
    )
  )
  assert.deepEqual(mpeg, {
    M1: {
      codec: 'MP3',
      rate: 44100,
      channels: 2,
      duration: Math.round(((1000 * 1152) / 44100) * 1000) / 1000
    },
    M2: {
      codec: 'MP3',
      rate: 22050,
      channels: 1,
      duration: Math.round(((500 * 576) / 22050) * 1000) / 1000
    },
    M3: { codec: 'MP2', rate: 44100, channels: 2, duration: null }
  })
  assert.ok(
    rows.every((r) => !r.id.startsWith('undefined')),
    'no track lands on an "undefined" release'
  )

  const noNum = rows.filter((r) => r.title === 'B · No Numbers')
  assert.deepEqual(
    noNum.map((r) => r.id.replace(/^album:[0-9a-f]{20}:/, '')).sort(),
    ['s01e01', 's01e02'],
    'numbered by folder position'
  )
  assert.equal(new Set(noNum.map((r) => r.seriesKey)).size, 1, 'one album')

  const discogs = rows.filter((r) => r.id.startsWith('discogs:'))
  assert.deepEqual(discogs.map((r) => r.id).sort(), [
    'discogs:r12345:s01e01',
    'discogs:r12345:s01e02'
  ])
  writeFileSync(join(discogsDir, '03 - T3.flac'), discogsTrack(3))
  const rescan = await (
    await fetch(`http://127.0.0.1:${port}/v1/plugins/watch-dir/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    })
  ).json()
  assert.deepEqual(
    rescan.items.map((i) => i.id),
    ['discogs:r12345:s01e03'],
    'an added track keeps its release id'
  )

  const blue = rows.filter((r) => r.id.startsWith('mb:'))
  for (const r of blue) assert.match(r.id, /^mb:0123456789abcdef0123456789abcdef:s01e\d{2}$/, r.id)
  assert.equal(
    blue[0].title,
    'John Coltrane · Blue Train',
    'every track carries the album as its title'
  )
  assert.equal(new Set(blue.map((r) => r.seriesKey)).size, 1, 'one album')
  assert.equal(new Set(blue.map((r) => r.season)).size, 1, 'one disc')
  assert.deepEqual(
    [...new Set(blue.map((r) => r.episode))].sort((a, b) => a - b),
    [1, 2, 3]
  )

  const first = blue.find((r) => r.episode === 1)
  assert.equal(first.music?.title, 'Blue Train', 'the track says its own name')
  assert.equal(first.music?.artist, 'John Coltrane')

  const m3u = await (await fetch(`http://127.0.0.1:${port}/v1/playlist.m3u`)).text()
  const lines = m3u.split('\n').filter((l) => l.startsWith('#EXTINF'))
  assert.equal(lines.length, rows.length + 1)
  assert.ok(lines.some((l) => /Blue Train/.test(l)))

  const json = JSON.stringify(rows)
  assert.ok(!json.includes(dir), 'no staging path in the catalog')
  assert.ok(!json.includes(albumDir), 'no album folder in the catalog')
})
