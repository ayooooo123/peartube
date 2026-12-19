import test from 'node:test'
import assert from 'node:assert/strict'
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as rumble from '../src/providers/rumble.js'
import * as soundcloud from '../src/providers/soundcloud.js'
import * as staging from '../src/providers/staging.js'
import { ALBUM_PIN, MIRRORED_LIST } from '../src/providers/staging.js'
import { createYoutubePlugin, youtubeRelease } from '../src/providers/youtube.js'

const { createRumblePlugin, rumbleRelease } = rumble
const { createSoundcloudPlugin, soundcloudRelease } = soundcloud

// Other modules import the search parsing from rumble.js and soundcloud.js. A namespace import gives `undefined` for
// a missing export, so a lost export fails an assertion here, not the load of this file.
test('rumble.js exports the Rumble search parsing', () => {
  assert.equal(rumble.RUMBLE_SEARCH_CAP, 20)
  assert.equal(typeof rumble.parseRumbleDuration, 'function')
  assert.equal(typeof rumble.parseRumbleSearchHtml, 'function')
  assert.equal(rumble.parseRumbleDuration('1:02:03'), 3723)
  const html =
    '<li class="video-listing-entry"><a href="/v7j0tou-a.html"><h3>A &amp; B</h3></a>' +
    '<span class="duration">4:05</span></li>'
  assert.deepEqual(rumble.parseRumbleSearchHtml(html), [
    {
      title: 'A & B',
      channel: null,
      length: 245,
      rumbleId: 'v7j0tou',
      url: 'https://rumble.com/v7j0tou-a.html',
      thumbnail: '/v1/providers/rumble/thumb/v7j0tou',
      video: true
    }
  ])
})

test('soundcloud.js exports the SoundCloud search parsing', () => {
  assert.equal(soundcloud.SOUNDCLOUD_SEARCH_CAP, 20)
  assert.equal(soundcloud.SOUNDCLOUD_BITRATE, 128)
  assert.equal(typeof soundcloud.normalizeSoundcloudResults, 'function')
  const data = {
    collection: [
      {
        id: 123,
        title: 'Song',
        permalink_url: 'https://soundcloud.com/a/song',
        user: { username: 'Artist' },
        duration: 61000
      }
    ]
  }
  assert.deepEqual(soundcloud.normalizeSoundcloudResults(data), [
    {
      title: 'Song',
      artist: 'Artist',
      length: 61,
      size: null,
      bitrate: 128,
      sample_rate: null,
      bit_depth: null,
      lossy: true,
      trackId: '123',
      url: 'https://soundcloud.com/a/song',
      channel: 'Artist',
      thumbnail: '/v1/providers/soundcloud/thumb/123'
    }
  ])
})

const album = { artist: 'Artist', album: 'Album' }
const titled = (extra) =>
  ['One', 'Two'].map((title, i) => ({ title, track: i + 1, ...extra(i + 1) }))

// Each provider with a stub download that writes the bytes of its URL, and records each path it wrote.
const providers = [
  {
    name: 'YouTube',
    folder: 'Artist - Album [YouTube]',
    release: youtubeRelease(album),
    payload: { tracks: titled((n) => ({ videoId: `aaaaaaaaaa${n}` })) },
    make: (opts) => createYoutubePlugin({ ...opts, info: async () => ({}) })
  },
  {
    name: 'SoundCloud',
    folder: 'Artist - Album [SoundCloud]',
    release: soundcloudRelease(album),
    payload: { tracks: titled((n) => ({ url: `https://soundcloud.com/artist/track-${n}` })) },
    make: (opts) => createSoundcloudPlugin({ ...opts, searchTracks: async () => [] })
  },
  {
    name: 'Rumble',
    folder: 'Artist - Album [Rumble]',
    release: rumbleRelease(album),
    payload: {
      audio: true,
      tracks: titled((n) => ({ url: `https://rumble.com/v1aa${n}-t.html` }))
    },
    make: (opts) => createRumblePlugin({ ...opts, fetchBytes: async () => ({ status: 404 }) })
  }
]
const rumbleVideo = {
  ...providers[2],
  folder: 'Video [Rumble]',
  payload: { title: 'Video', url: 'https://rumble.com/v1aa1-t.html', rumbleId: 'v1aa1' }
}

function setup(t, provider, placeAndScan = null) {
  const storage = mkdtempSync(join(tmpdir(), 'pt-provider-names-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const downloads = []
  const plugin = provider.make({
    node: { accountKey: 'tester' },
    storage,
    placeAndScan: placeAndScan && ((place) => placeAndScan(place, downloads)),
    download: async (url, outDir) => {
      const path = join(outDir, 'audio.m4a')
      writeFileSync(path, url)
      downloads.push(path)
      return { path }
    }
  })
  t.after(() => plugin.stop?.())
  const mirror = () => plugin.mirror({ ...album, ...provider.payload, wait: true })
  return { albumDir: join(storage, 'staging', provider.folder), mirror }
}

// Every file name and its bytes in `dir`.
const snapshot = (dir) =>
  Object.fromEntries(readdirSync(dir).map((n) => [n, readFileSync(join(dir, n), 'utf8')]))

for (const provider of providers) {
  test(`${provider.name}: a save with no free name for one track places no track`, async (t) => {
    const { albumDir, mirror } = setup(t, provider)
    // An earlier save of the same album, and a sidecar of another program at every numbered name of track 2.
    mkdirSync(albumDir, { recursive: true })
    writeFileSync(join(albumDir, ALBUM_PIN), JSON.stringify({ release: provider.release }))
    writeFileSync(join(albumDir, '02 - Two.m4a'), 'the earlier save')
    for (let n = 2; n <= 999; n++)
      writeFileSync(join(albumDir, `02 - Two (${n}).m4a.json`), '{"id":"theirs"}')
    const before = snapshot(albumDir)

    await assert.rejects(mirror(), /No free name for “02 - Two\.m4a”/)
    assert.deepEqual(
      snapshot(albumDir),
      before,
      'the folder holds the same files with the same bytes'
    )
  })

  test(`${provider.name}: a track placed before a failed move is in the mirrored list`, async (t) => {
    // The download of track 2 is gone when the files move, so its move fails after track 1 is placed.
    const { albumDir, mirror } = setup(t, provider, (place, downloads) => {
      rmSync(downloads[1])
      place()
    })

    await assert.rejects(mirror(), /ENOENT/)
    assert.deepEqual(
      readdirSync(albumDir).sort(),
      [MIRRORED_LIST, ALBUM_PIN, '.peartube-owners.json', '01 - One.m4a'].sort()
    )
    assert.deepEqual(JSON.parse(readFileSync(join(albumDir, MIRRORED_LIST), 'utf8')), [
      '01 - One.m4a'
    ])
  })
}

// Pins that do not show whose folder it is: cut short, not an object, or with no release.
const badPins = ['{"release":"yt:', 'null\n', '{"title":"Album"}\n', '{"release":""}\n']

test('pinnedRelease reads a pin, and fails on every read after a bad pin until a valid pin is there', (t) => {
  assert.equal(typeof staging.pinnedRelease, 'function', 'staging.js exports pinnedRelease')
  const root = mkdtempSync(join(tmpdir(), 'pt-album-pin-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.equal(staging.pinnedRelease(join(root, 'no folder')), null, 'no folder, no pin')
  const pin = join(root, ALBUM_PIN)
  writeFileSync(pin, JSON.stringify({ release: 'yt:abc', title: 'Album' }))
  assert.equal(staging.pinnedRelease(root), 'yt:abc')
  for (const text of badPins) {
    writeFileSync(pin, text)
    for (const read of ['a read', 'the next read'])
      assert.throws(() => staging.pinnedRelease(root), /state file/i, `${read} of ${text}`)
    assert.deepEqual(readdirSync(root), [ALBUM_PIN], 'the pin is not moved aside')
    assert.equal(readFileSync(pin, 'utf8'), text, 'and keeps its bytes')
  }
  rmSync(pin)
  assert.throws(
    () => staging.pinnedRelease(root),
    /state file/i,
    'the pin is gone, the block stays'
  )
  writeFileSync(pin, JSON.stringify({ release: 'yt:abc' }))
  let after
  assert.doesNotThrow(() => {
    after = staging.pinnedRelease(root)
  }, 'a valid pin ends the block')
  assert.equal(after, 'yt:abc')
  rmSync(pin)
  assert.equal(staging.pinnedRelease(root), null, 'and then a folder with no pin has no pin')
})

test('pinnedRelease fails on every read when only a moved-aside copy of the pin is there', (t) => {
  assert.equal(typeof staging.pinnedRelease, 'function', 'staging.js exports pinnedRelease')
  const root = mkdtempSync(join(tmpdir(), 'pt-album-pin-aside-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, `${ALBUM_PIN}.corrupt-20260101T000000Z`), '{"release":"yt:')
  for (const read of ['a read', 'the next read'])
    assert.throws(() => staging.pinnedRelease(root), /quarantined/, read)
})

for (const provider of providers) {
  // Every save of the folder fails, and writes nothing, until the folder shows whose it is.
  const rejectsTwice = async (mirror, albumDir) => {
    const before = snapshot(albumDir)
    for (const attempt of ['the save', 'the retry']) {
      await assert.rejects(mirror(), (err) => {
        assert.match(err.message, /holds an album pin that cannot be read/, attempt)
        assert.equal(err.status, 409, attempt)
        return true
      })
      assert.deepEqual(snapshot(albumDir), before, `${attempt} changes nothing in the folder`)
    }
  }

  test(`${provider.name}: a pin that cannot be read fails the save and its retry, until the pin is valid`, async (t) => {
    const { albumDir, mirror } = setup(t, provider, (place) => place())
    mkdirSync(albumDir, { recursive: true })
    writeFileSync(join(albumDir, ALBUM_PIN), badPins[0])
    await rejectsTwice(mirror, albumDir)

    rmSync(join(albumDir, ALBUM_PIN))
    await rejectsTwice(mirror, albumDir)

    writeFileSync(join(albumDir, ALBUM_PIN), JSON.stringify({ release: provider.release }))
    await assert.doesNotReject(mirror(), 'a valid pin of this release ends the block')
    assert.equal(
      JSON.parse(readFileSync(join(albumDir, ALBUM_PIN), 'utf8')).release,
      provider.release
    )
    assert.deepEqual(
      readdirSync(albumDir)
        .filter((n) => n.endsWith('.m4a'))
        .sort(),
      ['01 - One.m4a', '02 - Two.m4a']
    )
  })

  test(`${provider.name}: a folder with only a moved-aside copy of its pin fails the save and its retry`, async (t) => {
    const { albumDir, mirror } = setup(t, provider, (place) => place())
    mkdirSync(albumDir, { recursive: true })
    writeFileSync(join(albumDir, `${ALBUM_PIN}.corrupt-20260101T000000Z`), badPins[0])
    await rejectsTwice(mirror, albumDir)
    assert.equal(existsSync(join(albumDir, ALBUM_PIN)), false, 'no new pin is written')
  })
}

test('Rumble video: a video placed before its sidecar write fails is in the mirrored list', async (t) => {
  const write = fs.writeFileSync
  const restore = () => {
    fs.writeFileSync = write
    syncBuiltinESMExports()
  }
  t.after(restore)
  // The sidecar write fails, as on a full disk, after the video moved. The ESM import of `writeFileSync` in
  // save-jobs.js follows the change through `syncBuiltinESMExports`.
  const { albumDir, mirror } = setup(t, rumbleVideo, (place) => {
    fs.writeFileSync = (path, ...rest) => {
      if (path === join(albumDir, 'Video.m4a.json'))
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
      return write(path, ...rest)
    }
    syncBuiltinESMExports()
    try {
      place()
    } finally {
      restore()
    }
  })

  await assert.rejects(mirror(), /no space left on device/)
  assert.deepEqual(
    readdirSync(albumDir).sort(),
    [MIRRORED_LIST, '.peartube-owners.json', 'Video.m4a'].sort()
  )
  assert.deepEqual(JSON.parse(readFileSync(join(albumDir, MIRRORED_LIST), 'utf8')), ['Video.m4a'])
})
