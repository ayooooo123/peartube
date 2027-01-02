import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sleep } from './helpers/common.mjs'
import { buildTestFlac, callRelayApi, startBareRelay } from './helpers/relay.mjs'

const flac = (tags) => buildTestFlac(tags, { fill: tags.TITLE ? tags.TITLE.length : 0x11 })

function album(watch, folder, { artist, album, year, mbid }, titles, extra = {}) {
  const dir = join(watch, folder)
  mkdirSync(dir, { recursive: true })
  for (const [name, body] of Object.entries(extra)) writeFileSync(join(dir, name), body)
  titles.forEach((title, i) => {
    writeFileSync(
      join(dir, `${String(i + 1).padStart(2, '0')} - ${title}.flac`),
      flac({
        ALBUM: album,
        ALBUMARTIST: artist,
        TITLE: title,
        DATE: year,
        TRACKNUMBER: String(i + 1),
        MUSICBRAINZ_ALBUMID: mbid
      })
    )
  })
  return dir
}

test(
  'album delete in the import folder: mirrored folders go for good, owner folders stay on disk',
  { timeout: 240_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'peartube-remove-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const storage = join(dir, 'storage')
    const watch = join(dir, 'import')
    mkdirSync(storage, { recursive: true })
    const MB = {
      legacy: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      listed: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      owner: 'cccccccccccccccccccccccccccccccc',
      other: 'dddddddddddddddddddddddddddddddd'
    }
    const legacy = album(
      watch,
      'Legacy Artist - Pinned (2001)',
      { artist: 'Legacy Artist', album: 'Pinned', year: '2001', mbid: MB.legacy },
      ['One', 'Two', 'Three'],
      { '.peartube-album.json': JSON.stringify({ release: `mb:${MB.legacy}` }) + '\n' }
    )
    const listed = album(
      watch,
      'Listed Artist - Listed (2003)',
      { artist: 'Listed Artist', album: 'Listed', year: '2003', mbid: MB.listed },
      ['Alpha', 'Beta'],
      { '.peartube-mirrored.json': JSON.stringify(['01 - Alpha.flac', '02 - Beta.flac']) + '\n' }
    )
    const owner = album(
      watch,
      'Owner Artist - Own Rip (2002)',
      { artist: 'Owner Artist', album: 'Own Rip', year: '2002', mbid: MB.owner },
      ['Mine', 'Yours']
    )
    const other = album(
      watch,
      'Other Artist - Untouched (1999)',
      { artist: 'Other Artist', album: 'Untouched', year: '1999', mbid: MB.other },
      ['Stay']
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
    const call = (method, path, body) => callRelayApi(relay.base, method, path, body)
    const rows = async () => (await call('GET', '/v1/entries')).data.results
    const count = async (mbid) => (await rows()).filter((r) => r.seriesKey === `mb:${mbid}`).length
    const ledger = () =>
      Object.keys(JSON.parse(readFileSync(join(storage, 'mirror-watch.json'), 'utf8')))

    let all = []
    for (let i = 0; i < 120 && all.length < 8; i++) {
      all = await rows().catch(() => [])
      if (all.length < 8) await sleep(1000)
    }
    assert.equal(all.length, 8, `every track imported: ${all.map((r) => r.id)}`)

    const a = await call('POST', '/v1/entries/remove', { seriesKey: `mb:${MB.legacy}` })
    assert.equal(a.status, 200, JSON.stringify(a.data))
    assert.equal(a.data.removed.length, 3)
    assert.equal(a.data.filesDeleted, 3, JSON.stringify(a.data))
    assert.equal(existsSync(legacy), false, 'the emptied album folder and its pin are gone')
    assert.equal(
      ledger().some((k) => k.startsWith('Legacy Artist')),
      false
    )

    const b = await call('POST', '/v1/entries/remove', {
      ids: [`mb:${MB.listed}:s01e01`, `mb:${MB.listed}:s01e02`]
    })
    assert.equal(b.data.filesDeleted, 2, JSON.stringify(b.data))
    assert.equal(existsSync(listed), false)

    const c = await call('POST', '/v1/entries/remove', { seriesKey: `mb:${MB.owner}` })
    assert.deepEqual(
      c.data.removed.map((r) => r.file),
      ['kept', 'kept'],
      JSON.stringify(c.data)
    )
    assert.equal(c.data.filesDeleted, 0)
    assert.deepEqual(readdirSync(owner).sort(), ['01 - Mine.flac', '02 - Yours.flac'])
    assert.equal(ledger().filter((k) => k.startsWith('Owner Artist')).length, 2)

    const sweep = await call('POST', '/v1/plugins/watch-dir/run', {})
    assert.equal(sweep.data.ingested, 0, JSON.stringify(sweep.data))
    assert.deepEqual(
      [
        await count(MB.legacy),
        await count(MB.listed),
        await count(MB.owner),
        await count(MB.other)
      ],
      [0, 0, 0, 1]
    )

    writeFileSync(
      join(other, 'B1 Side Two.flac'),
      flac({ ALBUM: 'Untouched', ALBUMARTIST: 'Other Artist', TITLE: 'Side Two', DATE: '1999' })
    )
    const joined = await call('POST', '/v1/plugins/watch-dir/run', {})
    assert.equal(joined.data.ingested, 1, JSON.stringify(joined.data))
    const added = (await rows()).find((r) => r.music?.title === 'Side Two')
    assert.deepEqual(
      [added?.seriesKey, added?.episode, added?.title],
      [`mb:${MB.other}`, 2, 'Other Artist · Untouched']
    )

    const later = new Date(Date.now() + 5000)
    utimesSync(join(owner, '01 - Mine.flac'), later, later)
    const restore = await call('POST', '/v1/plugins/watch-dir/run', {})
    assert.equal(restore.data.ingested, 1, JSON.stringify(restore.data))
    assert.equal(await count(MB.owner), 1)
  }
)
