import test from 'node:test'
import assert from 'node:assert/strict'
import fs, {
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
import { createRumblePlugin, rumbleRelease } from '../src/providers/rumble.js'
import { createSoundcloudPlugin, soundcloudRelease } from '../src/providers/soundcloud.js'
import { ALBUM_PIN, MIRRORED_LIST } from '../src/providers/staging.js'
import { createYoutubePlugin, youtubeRelease } from '../src/providers/youtube.js'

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
      [MIRRORED_LIST, ALBUM_PIN, '01 - One.m4a'].sort()
    )
    assert.deepEqual(JSON.parse(readFileSync(join(albumDir, MIRRORED_LIST), 'utf8')), [
      '01 - One.m4a'
    ])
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
  assert.deepEqual(readdirSync(albumDir).sort(), [MIRRORED_LIST, 'Video.m4a'].sort())
  assert.deepEqual(JSON.parse(readFileSync(join(albumDir, MIRRORED_LIST), 'utf8')), ['Video.m4a'])
})
