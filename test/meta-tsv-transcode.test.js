import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import { createNode } from '../src/index.js'
import { createSettings } from '../src/settings.js'

let metaTranscode = null
try {
  metaTranscode = await import('../src/meta-transcode.js')
} catch (err) {
  void err
}

let metaTsv = null
try {
  metaTsv = await import('../src/meta-tsv.js')
} catch (err) {
  void err
}

let metaMirror = null
try {
  metaMirror = await import('../src/meta-mirror.js')
} catch (err) {
  void err
}

function makeTmpDir (t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-meta-tsv-transcode-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true }) })
  return dir
}

function makePng (width, height, salt = 0) {
  const buf = b4a.alloc(33)
  b4a.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'latin1')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  buf[24] = 8
  buf[25] = 2
  buf[32] = salt & 0xff
  return buf
}

function writeFfmpegStub (dir) {
  const stubPath = join(dir, 'ffmpeg-stub.mjs')
  const script = `#!${process.execPath}
const args = process.argv.slice(2)
const fIdx = args.indexOf('-f')
const fmt = fIdx >= 0 ? args[fIdx + 1] : ''
const vfIdx = args.indexOf('-vf')
const vf = vfIdx >= 0 ? args[vfIdx + 1] : ''

function makeWebpVp8x (width, height) {
  const buf = Buffer.alloc(32)
  buf.write('RIFF', 0, 'latin1')
  buf.writeUInt32LE(24, 4)
  buf.write('WEBPVP8X', 8, 'latin1')
  buf.writeUInt32LE(10, 16)
  const w1 = width - 1
  const h1 = height - 1
  buf[24] = w1 & 0xff
  buf[25] = (w1 >> 8) & 0xff
  buf[26] = (w1 >> 16) & 0xff
  buf[27] = h1 & 0xff
  buf[28] = (h1 >> 8) & 0xff
  buf[29] = (h1 >> 16) & 0xff
  return buf
}

process.stdin.resume()
process.stdin.on('end', () => {
  if (fmt === 'webp') {
    const m = /scale=(\\d+):(\\d+)/.exec(vf)
    const w = m ? Number(m[1]) : 300
    const h = m ? Number(m[2]) : 450
    process.stdout.write(makeWebpVp8x(w, h))
    process.exit(0)
  }
  if (fmt === 'rawvideo') {
    const m = /scale=(\\d+):(\\d+)/.exec(vf)
    const tw = m ? Number(m[1]) : 16
    const th = m ? Number(m[2]) : 16
    const out = Buffer.alloc(tw * th * 4)
    for (let i = 0; i < tw * th; i++) {
      out[i * 4] = (i * 7) & 0xff
      out[i * 4 + 1] = 110
      out[i * 4 + 2] = 200
      out[i * 4 + 3] = 255
    }
    process.stdout.write(out)
    process.exit(0)
  }
  process.exit(2)
})
`
  writeFileSync(stubPath, script, { mode: 0o755 })
  chmodSync(stubPath, 0o755)
  return stubPath
}

test('ingestImdbTsv streams basics + ratings TSV, filters rows, and rebuilds snapshot', { timeout: 45_000 }, async t => {
  assert.ok(metaTsv, 'src/meta-tsv.js must exist')
  assert.ok(metaMirror, 'src/meta-mirror.js must exist')
  const { createMetaMirror } = metaMirror

  const dir = makeTmpDir(t)
  const basicsPath = join(dir, 'title.basics.tsv')
  const ratingsPath = join(dir, 'title.ratings.tsv')

  const ratingsRows = [
    'tconst\taverageRating\tnumVotes',
    'tt0133093\t8.7\t2050000',
    'tt0234215\t7.2\t620000',
    'tt0903747\t9.5\t2100000',
    'tt9990001\t8.9\t50000',
    'tt9990002\t9.1\t50000',
    'tt9990003\t6.5\t400'
  ].join('\n') + '\n'

  const basicsRows = [
    'tconst\ttitleType\tprimaryTitle\toriginalTitle\tisAdult\tstartYear\tendYear\truntimeMinutes\tgenres',
    'tt0133093\tmovie\tThe Matrix\tThe Matrix\t0\t1999\t\\N\t136\tAction,Sci-Fi',
    'tt0234215\ttvMovie\tThe Matrix Reloaded\tThe Matrix Reloaded\t0\t2003\t\\N\t\\N\t\\N',
    'tt0903747\ttvSeries\tBreaking Bad\tBreaking Bad\t0\t2008\t2013\t49\tCrime,Drama',
    'tt9990001\tmovie\tAdult Title\tAdult Title\t1\t2020\t\\N\t90\tDrama',
    'tt9990002\ttvEpisode\tPilot Episode\tPilot Episode\t0\t2008\t\\N\t58\tCrime',
    'tt9990003\tmovie\tLow Vote Movie\tLow Vote Movie\t0\t2021\t\\N\t95\tDrama',
    'tt9990004\tshort\tA Short Film\tA Short Film\t0\t2022\t\\N\t12\tShort'
  ].join('\n') + '\n'

  writeFileSync(ratingsPath, ratingsRows, 'utf8')
  writeFileSync(basicsPath, basicsRows, 'utf8')

  const node = await createNode({ storage: makeTmpDir(t), bootstrap: [] })
  t.after(() => node.close())

  const ch = await node.meta.createChannel({ alias: 'IMDb TSV Import' })
  const mirror = createMetaMirror({ node, metaKey: ch.key })

  const res = await mirror.ingestImdbTsv({
    basicsPath,
    ratingsPath,
    minVotes: 1000,
    limit: 100,
    rebuild: true
  })

  assert.equal(res.imported, 3, 'should import only non-adult movies/series meeting minVotes')
  assert.equal(res.skipped, 4, 'should skip adult, episode, low-vote, and short rows')
  assert.ok(res.snapshot, 'should rebuild snapshot when rebuild=true')
  assert.equal(res.snapshot.titleCount, 3)

  const matrix = await node.meta.getCard('imdb:tt0133093')
  assert.ok(matrix)
  assert.equal(matrix.kind, 'movie')
  assert.equal(matrix.title, 'The Matrix')
  assert.equal(matrix.year, 1999)
  assert.equal(matrix.ratingX10, 87)
  assert.equal(matrix.runtimeMin, 136)
  assert.deepEqual(matrix.genres, ['Action', 'Sci-Fi'])

  const reloaded = await node.meta.getCard('imdb:tt0234215')
  assert.ok(reloaded)
  assert.equal(reloaded.runtimeMin, 0, '\\N runtime must parse as 0')
  assert.deepEqual(reloaded.genres, [], '\\N genres must parse as empty array')

  const bb = await node.meta.getCard('imdb:tt0903747')
  assert.ok(bb)
  assert.equal(bb.kind, 'series')
  assert.equal(bb.ratingX10, 95)

  assert.equal(await node.meta.getCard('imdb:tt9990001'), null, 'adult row must be skipped')
  assert.equal(await node.meta.getCard('imdb:tt9990002'), null, 'episode row must be skipped')
  assert.equal(await node.meta.getCard('imdb:tt9990003'), null, 'low-vote row must be skipped')

  const popularMovies = await node.meta.getList('movie', 'popular')
  assert.deepEqual(popularMovies.ids, ['imdb:tt0133093', 'imdb:tt0234215'])

  const hits = await node.meta.searchIndex('movie', 'mat')
  assert.ok(hits.some(h => h.id === 'imdb:tt0133093'), 'searchIndex("movie", "mat") must return The Matrix')
})

test('transcodeArtAndThumbHash graceful fallback, deterministic stub WebP + ThumbHash, and mirror integration', { timeout: 45_000 }, async t => {
  assert.ok(metaTranscode, 'src/meta-transcode.js must exist')
  assert.ok(metaMirror, 'src/meta-mirror.js must exist')
  const { ART_TIERS, transcodeArtAndThumbHash } = metaTranscode
  const { createMetaMirror } = metaMirror

  assert.deepEqual(ART_TIERS.poster, { w: 300, h: 450, q: 80 })
  assert.deepEqual(ART_TIERS.cover, { w: 500, h: 500, q: 82 })
  assert.deepEqual(ART_TIERS.backdrop, { w: 1280, h: 720, q: 78 })

  await assert.rejects(
    () => transcodeArtAndThumbHash(b4a.from('<html>not an image</html>')),
    /Invalid or oversized artwork/
  )

  const png = makePng(600, 900, 7)
  const missingBin = join(makeTmpDir(t), 'nonexistent-ffmpeg-binary')
  const fallback = await transcodeArtAndThumbHash(png, { tier: 'poster', ffmpegBin: missingBin })
  assert.equal(fallback.transcoded, false)
  assert.equal(fallback.mime, 'image/png')
  assert.equal(fallback.width, 600)
  assert.equal(fallback.height, 900)
  assert.equal(b4a.equals(fallback.bytes, png), true)
  assert.equal(fallback.thumbHash.byteLength, 0)

  const stubDir = makeTmpDir(t)
  const stubBin = writeFfmpegStub(stubDir)
  const transcoded = await transcodeArtAndThumbHash(png, { tier: 'poster', ffmpegBin: stubBin })
  assert.equal(transcoded.transcoded, true)
  assert.equal(transcoded.mime, 'image/webp')
  assert.equal(transcoded.width, 300)
  assert.equal(transcoded.height, 450)
  assert.ok(
    transcoded.thumbHash.byteLength >= 5 && transcoded.thumbHash.byteLength <= 25,
    `expected real <=25-byte ThumbHash, got ${transcoded.thumbHash.byteLength}`
  )

  // End-to-end mirror integration: mirrorCinemetaTitle populates card.thumbHash when transcode=true
  let baseUrl = ''
  const server = createServer((req, res) => {
    if (req.url === '/art/poster.png') {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(png)
      return
    }
    if (req.url === '/meta/movie/tt0133093.json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        meta: {
          id: 'tt0133093',
          type: 'movie',
          name: 'The Matrix',
          year: '1999',
          imdbRating: '8.7',
          genres: ['Sci-Fi'],
          poster: `${baseUrl}/art/poster.png`
        }
      }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  baseUrl = `http://127.0.0.1:${server.address().port}`

  const node = await createNode({ storage: makeTmpDir(t), bootstrap: [] })
  t.after(() => node.close())
  const ch = await node.meta.createChannel({ alias: 'Transcoded Mirror' })
  const mirror = createMetaMirror({
    node,
    metaKey: ch.key,
    cinemetaUrl: baseUrl,
    allowPrivate: true,
    transcode: true,
    ffmpegBin: stubBin
  })

  const res = await mirror.mirrorCinemetaTitle('tt0133093')
  assert.equal(res.skipped, false)
  assert.ok(
    res.card.thumbHash.byteLength >= 5 && res.card.thumbHash.byteLength <= 25,
    `mirrored card must carry real ThumbHash, got ${res.card.thumbHash.byteLength} bytes`
  )
  const storedArt = await node.meta.getArt(res.card.posterHash)
  assert.equal(storedArt.mime, 'image/webp')
  assert.equal(storedArt.width, 300)
  assert.equal(storedArt.height, 450)
})

test('settings validates and persists autoMirrorMetadata as a live boolean setting', t => {
  const dir = makeTmpDir(t)

  const envSettings = createSettings(dir, { PEARTUBE_AUTO_MIRROR_METADATA: '1' })
  assert.equal(envSettings.isLive('autoMirrorMetadata'), true)
  assert.equal(envSettings.get('autoMirrorMetadata'), true)
  assert.equal(envSettings.view().settings.autoMirrorMetadata.source, 'env')

  const s1 = createSettings(dir, {})
  assert.equal(s1.isLive('autoMirrorMetadata'), true)
  assert.equal(s1.get('autoMirrorMetadata'), false)
  assert.equal(s1.view().settings.autoMirrorMetadata.source, 'default')

  assert.throws(() => s1.update({ autoMirrorMetadata: 'yes' }), err => err.status === 400)

  const updated = s1.update({ autoMirrorMetadata: true })
  assert.deepEqual(updated.changed, ['autoMirrorMetadata'])
  assert.equal(updated.settings.autoMirrorMetadata.value, true)
  assert.equal(updated.settings.autoMirrorMetadata.source, 'file')
  assert.equal(updated.restartNeeded.includes('autoMirrorMetadata'), false)

  // Reloading from the same storage directory preserves persisted autoMirrorMetadata
  const s2 = createSettings(dir, {})
  assert.equal(s2.get('autoMirrorMetadata'), true)
  assert.equal(s2.view().settings.autoMirrorMetadata.source, 'file')

  // Setting to null reverts back to env / default
  s2.update({ autoMirrorMetadata: null })
  assert.equal(s2.get('autoMirrorMetadata'), false)
})
