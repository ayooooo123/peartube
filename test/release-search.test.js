// Release search: exact titles rank first and are never cut, the query sent to indexers is not
// doubled, and a slow indexer does not hold back the others. Provider answers are recorded
// fixtures served from a local HTTP server.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createExternalStreaming } from '../src/external/manager.js'
import { parseRelease, rankCandidates } from '../src/external/release-parser.js'
import { executeUnifiedSearch } from '../src/external/search-job.js'

// A Prowlarr answer for the text search `weeds`: newest first, 70 unrelated releases whose names
// contain "weed" (`Tumbleweeds`, `Weed Wars`, high seeders, 2160p) ahead of 7 Weeds (2005) releases.
const WEEDS_XML = readFileSync(
  new URL('./fixtures/release-search/weeds-torznab.xml', import.meta.url),
  'utf8'
)
const isWeeds = (title) => /^weeds\b(?![ .]and\b)/i.test(title)

async function torznabServer(t, { delayMs = 0, body = WEEDS_XML } = {}) {
  const asked = []
  const srv = createServer((req, res) => {
    asked.push(Object.fromEntries(new URL(req.url, 'http://x').searchParams))
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(body)
    }, delayMs)
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    srv.closeAllConnections?.()
    srv.close()
  })
  return { url: `http://127.0.0.1:${srv.address().port}/api`, asked }
}

function cfgWith(indexers) {
  return {
    allowExternalOverClearnet: true,
    shareMagnetIndex: false,
    indexers: indexers.map((ix, i) => ({ id: `ix${i}`, type: 'torznab', enabled: true, ...ix })),
    debrid: [],
    ranking: {},
    homeRelay: { enabled: false, url: '' }
  }
}

function search(rawReq, cfg, extra = {}) {
  return executeUnifiedSearch({
    rawReq,
    includePearTube: false,
    node: null,
    cfg,
    allowPrivateUrls: true,
    ...extra
  })
}

test('`weeds`: every Weeds release is kept and ranks above unrelated "weed" titles', async (t) => {
  const ix = await torznabServer(t)
  const { ranked } = await search(
    { query: 'weeds', title: 'weeds' },
    cfgWith([{ name: 'Prowlarr', url: ix.url }])
  )
  const titles = ranked.map((c) => c.title)
  assert.equal(titles.filter(isWeeds).length, 7, 'all 7 Weeds releases are listed')
  assert.deepEqual(
    titles.slice(0, 7).map(isWeeds),
    Array(7).fill(true),
    `Weeds releases first, got: ${titles.slice(0, 7).join(' | ')}`
  )
  assert.equal(ix.asked[0].q, 'weeds')
})

test('`Weeds S01E01` (query only): that episode first, then season-1 packs, other episodes after', async (t) => {
  const ix = await torznabServer(t)
  const { ranked } = await search(
    { query: 'Weeds S01E01' },
    cfgWith([{ name: 'Prowlarr', url: ix.url }])
  )
  const titles = ranked.map((c) => c.title)
  assert.match(titles[0], /^Weeds\.S01E01\./)
  const at = (re) => titles.findIndex((x) => re.test(x))
  assert.ok(
    at(/^Weeds\.S01\.1080p\.BluRay\.x265/) < at(/^Weeds\.S01E02/),
    'season-1 pack above S01E02'
  )
  assert.ok(
    at(/^Weeds\.S01E02/) > at(/^Weeds \(2005\) Season 1-8/),
    'multi-season pack above another episode'
  )
  assert.ok(
    at(/^Weeds\.S03E05/) < titles.findIndex((x) => !isWeeds(x)),
    'any Weeds above unrelated titles'
  )
  assert.equal(ix.asked[0].q, 'Weeds S01E01')
})

test('an episode already in the query is not sent twice to a text indexer', async (t) => {
  const ix = await torznabServer(t)
  await search(
    { query: 'Weeds S01E01', title: 'Weeds S01E01', type: 'series', season: 1, episode: 1 },
    cfgWith([{ name: 'Prowlarr', url: ix.url }])
  )
  assert.equal(ix.asked[0].t, 'search')
  assert.equal(ix.asked[0].q, 'Weeds S01E01')
})

test('`Weeds 2005`: Weeds first; a same-word title with another year below', async (t) => {
  const ix = await torznabServer(t)
  const { ranked } = await search(
    { query: 'Weeds 2005' },
    cfgWith([{ name: 'Prowlarr', url: ix.url }])
  )
  const titles = ranked.map((c) => c.title)
  assert.deepEqual(
    titles.slice(0, 7).map(isWeeds),
    Array(7).fill(true),
    titles.slice(0, 8).join(' | ')
  )
})

test('exact title outranks a cached 2160p release that only contains the word', () => {
  const ranked = rankCandidates(
    [
      {
        id: 'a',
        kind: 'magnet',
        title: 'Tumbleweeds.2016.2160p.UHD.BluRay.REMUX.HDR.HEVC.Atmos-EPSiLON',
        seeders: 900,
        cached: true
      },
      {
        id: 'b',
        kind: 'magnet',
        title: 'Weed.Wars.S01E01.1080p.WEB-DL.DDP5.1.H.264-NTb',
        seeders: 400
      },
      {
        id: 'c',
        kind: 'magnet',
        title: 'Weeds.S01E01.You.Cant.Miss.the.Bear.720p.HDTV.x264-ORENJI',
        seeders: 6
      }
    ],
    {},
    { title: ['weeds'], year: null, titleWithYear: null, season: null, episode: null }
  )
  assert.equal(ranked[0].id, 'c')
})

test('release names: multi-episode and title-year parsing', () => {
  const multi = parseRelease('Weeds.S01E01E02.720p.HDTV.x264-ORENJI')
  assert.equal(multi.season, 1)
  assert.equal(multi.episode, 1)
  assert.equal(parseRelease('Weeds S01 E03 1080p').episode, 3)
  assert.equal(parseRelease('Blade.Runner.2049.2017.1080p.BluRay.x264').year, 2017)
  assert.equal(parseRelease('Weeds (2005) Season 1-8 S01-S08 (1080p BluRay x265)').year, 2005)
})

test('a slow indexer does not delay the first answer; its rows merge in on the next ask', async (t) => {
  const fast = await torznabServer(t)
  const slow = await torznabServer(t, {
    delayMs: 3_000,
    body: WEEDS_XML.replace(
      /Weeds\.S01E01\.You\.Cant\.Miss\.the\.Bear\.720p\.HDTV\.x264-ORENJI/g,
      'Weeds.S01E01.1080p.BluRay.x265-SLOW'
    ).replace(/[0-9a-f]{40}/g, (h) => h.slice(0, 39) + (h[39] === '0' ? '1' : '0'))
  })
  const dir = mkdtempSync(join(tmpdir(), 'peartube-release-search-'))
  const ext = createExternalStreaming({
    storage: dir,
    getNode: () => null,
    getAcquirer: () => null,
    allowPrivateUrls: true
  })
  t.after(async () => {
    await ext.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await ext.updateConfig({
    indexers: [
      { type: 'torznab', name: 'Fast', url: fast.url, enabled: true },
      { type: 'torznab', name: 'Slow', url: slow.url, enabled: true }
    ]
  })
  const started = Date.now()
  const first = await ext.searchStreams({ query: 'weeds', partial: true })
  const firstMs = Date.now() - started
  assert.ok(firstMs < 1_500, `first answer took ${firstMs} ms`)
  assert.ok(isWeeds(first.candidates[0].title))
  assert.deepEqual(first.pending, ['Slow'])
  assert.equal(first.complete, false)

  let r = first
  while (r.complete === false)
    r = await ext.searchStreams({
      query: 'weeds',
      partial: true,
      searchId: r.searchId,
      version: r.version
    })
  assert.ok(
    r.candidates.some((c) => c.title === 'Weeds.S01E01.1080p.BluRay.x265-SLOW'),
    'slow rows merged'
  )
  assert.ok(
    r.candidates.findIndex((c) => !isWeeds(c.title)) >= 14,
    'both indexers’ Weeds rows rank first'
  )
})

test('the answer does not wait for sharing results to the P2P index', async (t) => {
  const ix = await torznabServer(t)
  const node = {
    privateRouting: false,
    searchMagnets: async () => [],
    publishMagnets: () => new Promise(() => {})
  }
  const cfg = { ...cfgWith([{ name: 'Prowlarr', url: ix.url }]), shareMagnetIndex: true }
  const started = Date.now()
  const { ranked } = await search({ query: 'weeds' }, cfg, { node })
  const ms = Date.now() - started
  assert.ok(ranked.length > 0)
  assert.ok(ms < 1_000, `search took ${ms} ms`)
})
