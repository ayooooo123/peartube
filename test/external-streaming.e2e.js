// E2E verification for Embedded MediaStorm Experience & External Streaming Providers:
//   - Private 0600 provider config store, secret redaction, secret preservation, connection tests
//   - Unified catalog browse & title detail (Cinemeta + library annotation)
//   - Multi-indexer fan-out (Stremio, Torznab, Newznab, Zilean, Nyaa), deduplication, cache checks & ranking
//   - Unified Play Cascade: external debrid fallback with byte-exact Range streaming and zero auto-save
//   - Usenet NZB -> pure-socket NNTP -> yEnc decode -> HTTP Range streaming
//   - Directed Save to PearTube (local Hypercore ingest -> subsequent Play hits PearTube first!)
//   - Directed Save to paired Home Relay (Bearer auth handoff to /v1/acquire)
//   - Provider settings stay on this device
//   - Private Routing fail-closed guard (403 unless allowExternalOverClearnet is enabled)
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import b4a from 'b4a'
import { createNode } from '../src/index.js'
import { openPeerApi } from '../src/peer-api.js'

const RESULT_FILE = join(process.cwd(), 'desktop/target/e2e/external-streaming-result.json')
const HASH_CACHED = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const HASH_UNCACHED = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const HASH_CAM = 'cccccccccccccccccccccccccccccccccccccccc'
const HASH_ZILEAN = 'dddddddddddddddddddddddddddddddddddddddd'
const HASH_NYAA = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'

function encodeYenc(buf, name = 'clip.mkv') {
  let body = ''
  for (let i = 0; i < buf.length; i++) {
    const b = (buf[i] + 42) & 0xff
    if (b === 0x00 || b === 0x0a || b === 0x0d || b === 0x3d) {
      body += '=' + String.fromCharCode((b + 64) & 0xff)
    } else {
      body += String.fromCharCode(b)
    }
  }
  return `=ybegin line=128 size=${buf.length} name=${name}\r\n=ypart begin=1 end=${buf.length}\r\n${body}\r\n=yend size=${buf.length}\r\n`
}

function listenHttp(handler) {
  return new Promise((resolve, reject) => {
    const srv = createHttpServer(handler)
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      resolve({
        srv,
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => srv.close(() => r()))
      })
    })
  })
}

function readReqBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(b4a.toString(b4a.concat(chunks), 'utf8')))
  })
}

async function apiJson(baseUrl, path, { method = 'GET', body = null } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  })
  const text = await res.text()
  let data = null
  try {
    data = JSON.parse(text)
  } catch (err) {
    void err
  }
  return { status: res.status, data, text }
}

async function waitFor(fn, { timeoutMs = 15_000, intervalMs = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

test('embedded MediaStorm external streaming, play cascade, NNTP, directed save, and privacy guard', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'peartube-ext-e2e-'))
  const cleanup = []
  const metrics = { passed: false, checks: {} }

  try {
    // 1. Mock media payload (64 KiB Matroska EBML header + deterministic pattern)
    const mediaPayload = b4a.alloc(65536)
    mediaPayload.set([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01], 0)
    for (let i = 9; i < mediaPayload.length; i++) mediaPayload[i] = (i * 31 + 7) & 0xff

    const cdn = await listenHttp((req, res) => {
      const range = req.headers.range
      const total = mediaPayload.length
      if (range) {
        const m = /bytes=(\d+)-(\d*)/.exec(range)
        const start = m ? Number(m[1]) : 0
        const end = m && m[2] ? Math.min(total - 1, Number(m[2])) : total - 1
        const slice = mediaPayload.subarray(start, end + 1)
        res.writeHead(206, {
          'content-type': 'video/x-matroska',
          'accept-ranges': 'bytes',
          'content-range': `bytes ${start}-${end}/${total}`,
          'content-length': String(slice.length)
        })
        res.end(req.method === 'HEAD' ? undefined : slice)
        return
      }
      res.writeHead(200, {
        'content-type': 'video/x-matroska',
        'accept-ranges': 'bytes',
        'content-length': String(total)
      })
      res.end(req.method === 'HEAD' ? undefined : mediaPayload)
    })
    cleanup.push(cdn.close)

    // 2. Mock NNTP server (yEnc-encoded payload)
    const nntpPayload = b4a.from(
      'PEARTUBE-NNTP-USENET-STREAM-PAYLOAD-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'
    )
    const yencBody = encodeYenc(nntpPayload, 'The.Matrix.1999.1080p.mkv')
    const nntpSrv = createTcpServer((sock) => {
      sock.write('200 Mock NNTP Ready\r\n')
      let buf = ''
      sock.on('data', (chunk) => {
        buf += chunk.toString('latin1')
        let idx
        while ((idx = buf.indexOf('\r\n')) !== -1) {
          const line = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          if (line.startsWith('AUTHINFO USER ')) sock.write('381 Pass required\r\n')
          else if (line.startsWith('AUTHINFO PASS ')) sock.write('281 Auth ok\r\n')
          else if (line.startsWith('BODY ')) sock.write(`222 Body follows\r\n${yencBody}.\r\n`)
          else if (line === 'QUIT') {
            sock.write('205 Bye\r\n')
            sock.end()
          } else sock.write('500 Unknown\r\n')
        }
      })
    })
    const nntpPort = await new Promise((resolve, reject) => {
      nntpSrv.once('error', reject)
      nntpSrv.listen(0, '127.0.0.1', () => resolve(nntpSrv.address().port))
    })
    cleanup.push(() => new Promise((r) => nntpSrv.close(() => r())))

    // 3. Mock External Ecosystem server (Cinemeta + Real-Debrid + TorBox + Stremio + Torznab + Newznab + Zilean + Nyaa + Home Relay)
    let debridCalls = 0
    const relayAcquired = []
    let ecoUrl = ''
    const eco = await listenHttp(async (req, res) => {
      const u = new URL(req.url, ecoUrl)
      const p = u.pathname
      const sendJson = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json' })
        res.end(JSON.stringify(obj))
      }
      const sendXml = (code, xml) => {
        res.writeHead(code, { 'content-type': 'application/xml' })
        res.end(xml)
      }

      // Cinemeta mock
      if (p.startsWith('/cinemeta/catalog/movie/')) {
        return sendJson(200, {
          metas: [
            {
              id: 'tt0133093',
              type: 'movie',
              name: 'The Matrix',
              releaseInfo: '1999',
              imdbRating: '8.7',
              genres: ['Sci-Fi', 'Action']
            }
          ]
        })
      }
      if (p === '/cinemeta/meta/movie/tt0133093.json') {
        return sendJson(200, {
          meta: {
            id: 'tt0133093',
            type: 'movie',
            name: 'The Matrix',
            releaseInfo: '1999',
            imdbRating: '8.7',
            description: 'Follow the white rabbit.'
          }
        })
      }

      // Real-Debrid mock
      if (p.startsWith('/rd/')) {
        if (req.headers.authorization !== 'Bearer rd-secret-token-999')
          return sendJson(401, { error: 'bad_token' })
        if (p === '/rd/user') return sendJson(200, { username: 'rd-tester', type: 'premium' })
        if (p === '/rd/torrents/addMagnet') {
          debridCalls += 1
          return sendJson(201, { id: 'rd-job-1' })
        }
        if (p === '/rd/torrents/info/rd-job-1') {
          return sendJson(200, {
            id: 'rd-job-1',
            status: 'downloaded',
            files: [
              { id: 1, path: '/sample.mkv', bytes: 500000 },
              {
                id: 2,
                path: '/The.Matrix.1999.2160p.DV.BluRay.HEVC.Atmos.mkv',
                bytes: mediaPayload.length
              }
            ],
            links: ['https://real-debrid.example/d/LINK1']
          })
        }
        if (p === '/rd/torrents/selectFiles/rd-job-1') {
          res.writeHead(204)
          res.end()
          return
        }
        if (p === '/rd/unrestrict/link') {
          return sendJson(200, {
            download: `${cdn.url}/matrix-2160p.mkv`,
            filename: 'The.Matrix.1999.2160p.DV.BluRay.HEVC.Atmos.mkv',
            filesize: mediaPayload.length
          })
        }
      }

      // TorBox mock
      if (p.startsWith('/tb/')) {
        if (req.headers.authorization !== 'Bearer tb-secret-token-888')
          return sendJson(401, { detail: 'bad_token' })
        if (p === '/tb/user/me')
          return sendJson(200, { success: true, data: { email: 'tb@example.com' } })
        if (p === '/tb/torrents/checkcached') {
          return sendJson(200, { success: true, data: { [HASH_CACHED]: { name: 'cached' } } })
        }
        if (p === '/tb/torrents/createtorrent') {
          debridCalls += 1
          return sendJson(200, { success: true, data: { torrent_id: 42 } })
        }
        if (p === '/tb/torrents/mylist') {
          return sendJson(200, {
            success: true,
            data: {
              id: 42,
              download_state: 'cached',
              download_present: true,
              files: [{ id: 7, name: 'The.Matrix.1999.2160p.mkv', size: mediaPayload.length }]
            }
          })
        }
        if (p === '/tb/torrents/requestdl') {
          return sendJson(200, { success: true, data: `${cdn.url}/matrix-tb.mkv` })
        }
      }

      // Stremio addon mock (Torrentio-style)
      if (p === '/stremio/manifest.json')
        return sendJson(200, { id: 'mock.torrentio', name: 'MockTorrentio', version: '1.0.0' })
      if (p === '/stremio/stream/movie/tt0133093.json') {
        return sendJson(200, {
          streams: [
            {
              name: 'Torrentio\n4k',
              title: 'The.Matrix.1999.2160p.DV.BluRay.HEVC.Atmos-GROUP\n👤 140 💾 18.4 GB',
              infoHash: HASH_CACHED,
              fileIdx: 1,
              behaviorHints: {
                filename: 'The.Matrix.1999.2160p.DV.BluRay.HEVC.Atmos-GROUP.mkv',
                videoSize: mediaPayload.length
              }
            },
            {
              name: 'Torrentio\nCAM',
              title: 'The.Matrix.1999.HDCAM.x264-BAD\n👤 50 💾 1.2 GB',
              infoHash: HASH_CAM
            }
          ]
        })
      }

      // Torznab mock (Prowlarr/Jackett)
      if (p === '/torznab') {
        if (u.searchParams.get('t') === 'caps')
          return sendXml(200, '<caps><searching><movie-search available="yes"/></searching></caps>')
        return sendXml(
          200,
          `<rss><channel>
          <item>
            <title>The.Matrix.1999.1080p.WEB-DL.H264-ALT</title>
            <torznab:attr name="infohash" value="${HASH_UNCACHED}"/>
            <torznab:attr name="seeders" value="25"/>
            <torznab:attr name="size" value="4200000000"/>
          </item>
        </channel></rss>`
        )
      }

      // Newznab mock + NZB download
      if (p === '/newznab') {
        if (u.searchParams.get('t') === 'caps')
          return sendXml(200, '<caps><searching><movie-search available="yes"/></searching></caps>')
        return sendXml(
          200,
          `<rss><channel>
          <item>
            <title>The.Matrix.1999.1080p.BluRay.x265-USENET</title>
            <enclosure url="${ecoUrl}/nzb/matrix.nzb" length="${nntpPayload.length}" type="application/x-nzb"/>
            <newznab:attr name="size" value="${nntpPayload.length}"/>
            <newznab:attr name="grabs" value="80"/>
          </item>
        </channel></rss>`
        )
      }
      if (p === '/nzb/matrix.nzb') {
        return sendXml(
          200,
          `<?xml version="1.0" encoding="UTF-8"?>
          <nzb>
            <file subject='The Matrix "The.Matrix.1999.1080p.mkv" yEnc (1/1)'>
              <segments><segment bytes="${nntpPayload.length}" number="1">seg1@mock.nntp</segment></segments>
            </file>
          </nzb>`
        )
      }

      // Zilean mock
      if (p === '/zilean/healthchecks/ping') {
        res.writeHead(200)
        res.end('Healthy')
        return
      }
      if (p === '/zilean/dmm/filtered') {
        return sendJson(200, [
          {
            info_hash: HASH_ZILEAN,
            raw_title: 'The.Matrix.1999.1080p.BluRay.HEVC-ZIL',
            size: 8000000000
          }
        ])
      }

      // Nyaa mock
      if (p === '/nyaa/') {
        return sendXml(
          200,
          `<rss><channel><item>
          <title>[SubsPlease] The Matrix - 01 (1080p)</title>
          <nyaa:infoHash>${HASH_NYAA}</nyaa:infoHash>
          <nyaa:seeders>12</nyaa:seeders>
          <nyaa:size>1.4 GiB</nyaa:size>
        </item></channel></rss>`
        )
      }

      // Home Relay mock
      if (p === '/relay/v1/status') return sendJson(200, { tracker: '1'.repeat(64) })
      if (p === '/relay/v1/acquire') {
        if (req.headers.authorization !== 'Bearer home-relay-token-777')
          return sendJson(401, { error: 'Unauthorized' })
        const body = JSON.parse(await readReqBody(req))
        relayAcquired.push(body)
        return sendJson(200, {
          jobId: 'relay-job-1',
          status: 'queued',
          id: body.id,
          title: body.title
        })
      }

      res.writeHead(404)
      res.end()
    })
    ecoUrl = eco.url
    cleanup.push(eco.close)

    // 4. Open a real PearTube node + embedded peer-api (exact app runtime path!)
    const peerDir = join(tmp, 'peer-a')
    const node = await createNode({ storage: peerDir, join: false, worklet: true })
    cleanup.push(() => node.close())
    const peerApi = await openPeerApi({
      node,
      storage: peerDir,
      preferredPort: 0,
      allowPrivateUrls: true
    })
    cleanup.push(() => peerApi.close())
    peerApi.settings.update({ cinemetaUrl: `${ecoUrl}/cinemeta` })

    // Case 1: Configure providers/indexers/usenet/home-relay, check 0600 + secret redaction + live tests
    const putCfg = await apiJson(peerApi.url, '/v1/external/config', {
      method: 'PUT',
      body: {
        debrid: [
          {
            id: 'tb1',
            type: 'torbox',
            name: 'TorBox',
            apiKey: 'tb-secret-token-888',
            baseUrl: `${ecoUrl}/tb`,
            priority: 0
          },
          {
            id: 'rd1',
            type: 'realdebrid',
            name: 'Real-Debrid',
            apiKey: 'rd-secret-token-999',
            baseUrl: `${ecoUrl}/rd`,
            priority: 1
          }
        ],
        indexers: [
          { id: 'ix-stremio', type: 'stremio', name: 'MockTorrentio', url: `${ecoUrl}/stremio` },
          {
            id: 'ix-torz',
            type: 'torznab',
            name: 'MockProwlarr',
            url: `${ecoUrl}/torznab`,
            apiKey: 'nab-key-1'
          },
          {
            id: 'ix-newz',
            type: 'newznab',
            name: 'MockUsenetIdx',
            url: `${ecoUrl}/newznab`,
            apiKey: 'nab-key-2'
          },
          { id: 'ix-zil', type: 'zilean', name: 'MockZilean', url: `${ecoUrl}/zilean` },
          { id: 'ix-nyaa', type: 'nyaa', name: 'MockNyaa', url: `${ecoUrl}/nyaa` }
        ],
        usenet: {
          servers: [
            {
              id: 'nntp1',
              name: 'MockNNTP',
              host: '127.0.0.1',
              port: nntpPort,
              tls: false,
              username: 'u',
              password: 'p'
            }
          ]
        },
        homeRelay: { enabled: true, url: `${ecoUrl}/relay`, apiToken: 'home-relay-token-777' }
      }
    })
    assert.equal(putCfg.status, 200)
    assert.equal(putCfg.data.capabilities.ready, true)
    assert.equal(putCfg.data.capabilities.debridCount, 2)
    assert.equal(putCfg.data.capabilities.indexerCount, 5)
    assert.equal(putCfg.data.capabilities.usenetReady, true)
    assert.equal(putCfg.data.capabilities.homeRelayConfigured, true)
    // Secrets must NEVER appear in GET/PUT view
    assert.ok(!putCfg.text.includes('rd-secret-token-999'))
    assert.ok(!putCfg.text.includes('tb-secret-token-888'))
    assert.ok(!putCfg.text.includes('home-relay-token-777'))
    const fileMode = statSync(join(peerDir, 'external-providers.json')).mode & 0o777
    assert.equal(fileMode, 0o600)

    // Test every provider/indexer connection
    for (const target of [
      { kind: 'debrid', id: 'tb1' },
      { kind: 'debrid', id: 'rd1' },
      { kind: 'indexer', id: 'ix-stremio' },
      { kind: 'indexer', id: 'ix-torz' },
      { kind: 'indexer', id: 'ix-newz' },
      { kind: 'indexer', id: 'ix-zil' },
      { kind: 'indexer', id: 'ix-nyaa' },
      { kind: 'usenet', id: 'nntp1' },
      { kind: 'homeRelay' }
    ]) {
      const tRes = await apiJson(peerApi.url, '/v1/external/test', { method: 'POST', body: target })
      assert.equal(tRes.status, 200, `Test failed for ${target.kind}/${target.id}: ${tRes.text}`)
      assert.equal(tRes.data.ok, true)
    }
    metrics.checks.configAndTests = true

    // Case 2: Catalog browse & detail
    const catRes = await apiJson(peerApi.url, '/v1/catalog/browse?type=movie&list=top')
    assert.equal(catRes.status, 200)
    assert.equal(catRes.data.items.length, 1)
    assert.equal(catRes.data.items[0].imdbId, 'tt0133093')
    assert.equal(catRes.data.items[0].inLibrary, false)
    const detRes = await apiJson(peerApi.url, '/v1/catalog/title/tt0133093')
    assert.equal(detRes.status, 200)
    assert.equal(detRes.data.title, 'The Matrix')
    metrics.checks.catalog = true

    // Case 3: Multi-indexer search + cache check + ranking
    const searchRes = await apiJson(peerApi.url, '/v1/external/search', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix', year: 1999 }
    })
    assert.equal(searchRes.status, 200)
    assert.equal(searchRes.data.errors.length, 0)
    assert.equal(searchRes.data.candidates.length, 6)
    const top = searchRes.data.candidates[0]
    assert.equal(top.cached, true)
    assert.ok(top.badges.includes('2160p'))
    assert.ok(top.badges.includes('DV'))
    const camRow = searchRes.data.candidates.find((c) => c.title.includes('HDCAM'))
    assert.equal(camRow.rejected, true)
    metrics.checks.searchAndRank = true

    // Case 4: Unified Play Cascade (not in PearTube yet -> auto-resolves via Debrid -> Range proxy -> ZERO auto-save!)
    const playExt = await apiJson(peerApi.url, '/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix', year: 1999 }
    })
    assert.equal(playExt.status, 200)
    assert.equal(playExt.data.mode, 'external')
    assert.equal(playExt.data.canSaveToPearTube, true)
    assert.ok(playExt.data.streamUrl.startsWith('/v1/external/stream/'))

    const headRes = await fetch(`${peerApi.url}${playExt.data.streamUrl}`, { method: 'HEAD' })
    assert.equal(headRes.status, 200)
    assert.equal(Number(headRes.headers.get('content-length')), mediaPayload.length)

    const rangeRes = await fetch(`${peerApi.url}${playExt.data.streamUrl}`, {
      headers: { range: 'bytes=1024-2047' }
    })
    assert.equal(rangeRes.status, 206)
    const rangeBuf = b4a.from(await rangeRes.arrayBuffer())
    assert.equal(b4a.compare(rangeBuf, mediaPayload.subarray(1024, 2048)), 0)

    // Verify NOTHING was saved to PearTube automatically!
    assert.equal((await node.search('imdb:tt0133093')).length, 0)
    metrics.checks.externalPlayAndRange = true

    // Case 4b: Next-episode prewarm cache hit (zero extra debrid calls on subsequent play!)
    const callsBeforePrewarm = debridCalls
    const prewarmRes = await apiJson(peerApi.url, '/v1/external/prewarm', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix', year: 1999 }
    })
    assert.equal(prewarmRes.status, 200)
    assert.equal(prewarmRes.data.ok, true)
    assert.equal(prewarmRes.data.cached, true)
    const playWarmed = await apiJson(peerApi.url, '/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix', year: 1999 }
    })
    assert.equal(playWarmed.status, 200)
    assert.equal(playWarmed.data.prewarmed, true)
    assert.equal(debridCalls, callsBeforePrewarm)
    metrics.checks.prewarmCacheHit = true

    // Case 5: Usenet NZB -> NNTP -> yEnc -> Range stream
    const nzbCandidate = searchRes.data.candidates.find((c) => c.kind === 'nzb')
    assert.ok(nzbCandidate, 'expected Newznab NZB candidate')
    const nzbPlay = await apiJson(peerApi.url, '/v1/external/resolve', {
      method: 'POST',
      body: { candidateId: nzbCandidate.id }
    })
    assert.equal(nzbPlay.status, 200)
    const nzbRange = await fetch(`${peerApi.url}${nzbPlay.data.streamUrl}`, {
      headers: { range: 'bytes=9-28' }
    })
    assert.equal(nzbRange.status, 206)
    const nzbText = await nzbRange.text()
    assert.equal(nzbText, b4a.toString(nntpPayload.subarray(9, 29), 'utf8'))
    metrics.checks.usenetNntpRange = true

    // Case 6: Directed Save to PearTube (local) -> becomes PearTube-first on next Play!
    const saveLocal = await apiJson(peerApi.url, '/v1/external/save', {
      method: 'POST',
      body: {
        token: playExt.data.token,
        id: 'imdb:tt0133093',
        title: 'The Matrix',
        year: 1999,
        target: 'local'
      }
    })
    assert.equal(saveLocal.status, 200)
    assert.equal(saveLocal.data.target, 'local')

    const ingested = await waitFor(
      async () => {
        const hits = await node.search('imdb:tt0133093')
        return hits.find((e) => e.local || (e.size > 0 && e.cachedBytes >= e.size)) || null
      },
      { label: 'local Hypercore ingest of imdb:tt0133093' }
    )
    assert.ok(ingested.streamUrl)

    const callsBeforePt = debridCalls
    const playPt = await apiJson(peerApi.url, '/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix', year: 1999 }
    })
    assert.equal(playPt.status, 200)
    assert.equal(playPt.data.mode, 'peartube')
    assert.equal(playPt.data.source, 'library')
    assert.equal(debridCalls, callsBeforePt, 'PearTube-first play must NOT hit external debrid')
    metrics.checks.directedSaveAndPearTubeFirst = true

    // Case 7: Directed Save to paired Home Relay
    const saveRelay = await apiJson(peerApi.url, '/v1/external/save', {
      method: 'POST',
      body: {
        token: playExt.data.token,
        id: 'imdb:tt0133093',
        title: 'The Matrix',
        year: 1999,
        target: 'relay'
      }
    })
    assert.equal(saveRelay.status, 200)
    assert.equal(saveRelay.data.target, 'relay')
    assert.equal(relayAcquired.length, 1)
    assert.equal(relayAcquired[0].id, 'imdb:tt0133093')
    metrics.checks.homeRelayHandoff = true

    // Case 8: Provider settings stay on this device
    node.setupVault({ passphrase: 'test-passphrase-1234' })
    assert.equal(node.vaultStatus().configured, true)
    assert.equal(node.vaultStatus().locked, false)
    await apiJson(peerApi.url, '/v1/external/config', {
      method: 'PUT',
      body: { ranking: { maxResolution: '1080p', preferHdr: false } }
    })
    const accState = await node.accountState()
    assert.equal(accState.externalConfig, null)
    metrics.checks.providerSettingsStayLocal = true

    // Case 9: Private Routing fail-closed guard
    const privDir = join(tmp, 'peer-priv')
    const privNode = await createNode({
      storage: privDir,
      join: false,
      worklet: true,
      privateRouting: true
    })
    cleanup.push(() => privNode.close())
    const privApi = await openPeerApi({
      node: privNode,
      storage: privDir,
      preferredPort: 0,
      allowPrivateUrls: true
    })
    cleanup.push(() => privApi.close())
    const blocked = await apiJson(privApi.url, '/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix' }
    })
    assert.equal(blocked.status, 403)
    metrics.checks.privateRoutingGuard = true

    metrics.passed = true
  } finally {
    await Promise.allSettled(cleanup.reverse().map(async (fn) => fn()))
    rmSync(tmp, { recursive: true, force: true })
    mkdirSync(join(process.cwd(), 'desktop/target/e2e'), { recursive: true })
    writeFileSync(
      RESULT_FILE,
      JSON.stringify({ ...metrics, at: new Date().toISOString() }, null, 2) + '\n'
    )
  }
})
