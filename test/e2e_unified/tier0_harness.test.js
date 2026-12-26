import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createConnection } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { assertNever, measureTiming, verifyByteSlices, waitFor } from './lib/assertions.mjs'
import { launchBrowser } from './lib/cdp-browser.mjs'
import {
  bencodeDecode,
  bencodeDecodePrefix,
  bencodeEncode,
  buildSyntheticMkv,
  buildSyntheticMp4,
  createLocalSwarm
} from './lib/local-torrent-swarm.mjs'
import { startMockEcosystem } from './lib/mock-ecosystem.mjs'
import { freePort, startRelay, startTestnet, withTempDir } from './lib/relay-harness.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

function encodePercent(buf) {
  let out = ''
  for (let i = 0; i < buf.length; i++) out += '%' + buf[i].toString(16).padStart(2, '0')
  return out
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('assertions.mjs: waitFor, verifyByteSlices, measureTiming, assertNever', async () => {
  let attempts = 0
  const ok = await waitFor(
    () => {
      attempts += 1
      if (attempts === 1) throw new Error('transient startup race')
      return attempts >= 3 ? 'ready-ok' : false
    },
    { timeoutMs: 2_000, intervalMs: 20, label: 'retry-condition' }
  )
  assert.equal(ok, 'ready-ok')
  assert.equal(attempts, 3)

  await assert.rejects(
    () =>
      waitFor(
        () => {
          throw new Error('still booting')
        },
        { timeoutMs: 120, intervalMs: 20, label: 'deadline-check' }
      ),
    /Timed out after 120ms waiting for deadline-check: still booting/
  )

  const expected = Buffer.from([10, 20, 30, 40, 50, 60])
  verifyByteSlices(Buffer.from([30, 40, 50]), expected, 2)
  assert.throws(
    () => verifyByteSlices(Buffer.from([30, 41, 50]), expected, 2),
    /Byte mismatch at offset 3/
  )
  assert.throws(
    () => verifyByteSlices(Buffer.from([20, 30, 40]), expected, 2),
    /Byte mismatch at offset 2/
  )

  const timed = await measureTiming(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25))
    return 42
  })
  assert.equal(timed.result, 42)
  assert.ok(timed.elapsedMs >= 15, `Expected elapsedMs >= 15, got ${timed.elapsedMs}`)

  assert.throws(() => assertNever('bad-state', 'unreachable branch'), /unreachable branch/)
})

test('local-torrent-swarm.mjs: bencode, MKV/MP4 builders, raw tracker, multi-file selective leech', async () => {
  const sampleObj = {
    zKey: Buffer.from([0x00, 0xfe, 0xff, 0x80]),
    aKey: -42,
    list: [0, 'hello', Buffer.from('bin')]
  }
  const encoded = bencodeEncode(sampleObj)
  const decoded = bencodeDecode(encoded)
  assert.equal(decoded.aKey, -42)
  assert.deepEqual(decoded.zKey, sampleObj.zKey)
  assert.equal(decoded.list[0], 0)
  assert.equal(decoded.list[1].toString('utf8'), 'hello')

  const prefixed = Buffer.concat([encoded, Buffer.from('RAW_PAYLOAD')])
  const prefRes = bencodeDecodePrefix(prefixed, 0)
  assert.equal(prefRes.bytesRead, encoded.length)
  assert.equal(prefixed.subarray(prefRes.bytesRead).toString('utf8'), 'RAW_PAYLOAD')

  const mkv = buildSyntheticMkv(40_000, 17)
  assert.deepEqual([...mkv.subarray(0, 4)], [0x1a, 0x45, 0xdf, 0xa3])
  assert.equal(mkv.subarray(0, 128).toString('latin1').toLowerCase().includes('webm'), false)
  assert.ok(mkv.includes(Buffer.from('V_MPEG4/ISO/AVC', 'ascii')))

  const mp4 = buildSyntheticMp4(25_000, 29)
  assert.equal(mp4.subarray(4, 8).toString('ascii'), 'ftyp')
  assert.equal(mp4.subarray(8, 12).toString('ascii'), 'isom')
  assert.ok(mp4.indexOf(Buffer.from('moov', 'ascii')) < mp4.indexOf(Buffer.from('mdat', 'ascii')))
  verifyByteSlices(mkv.subarray(20_000, 20_512), mkv, 20_000)
  assert.throws(() => verifyByteSlices(mkv.subarray(20_001, 20_513), mkv, 20_000), /Byte mismatch/)

  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  try {
    const file0 = buildSyntheticMp4(20_000, 1)
    const file1 = mkv
    const file2 = mp4
    const fixture = swarm.addTorrentFixture({
      name: 'SeasonPack',
      files: [
        { path: 'Show.S01E01.mp4', data: file0 },
        { path: 'Show.S01E02.mkv', data: file1 },
        { path: 'Show.S01E03.mp4', data: file2 }
      ]
    })

    assert.equal(fixture.files.length, 3)
    assert.equal(fixture.pieceLength, 16384)
    assert.ok(fixture.numPieces >= 5)

    // Verify raw %XX binary info_hash query & BEP 23 compact peers without UTF-8 corruption.
    const rawHash = Buffer.from(fixture.infoHash, 'hex')
    const rawPeer = Buffer.from('0102030405060708090a0b0c0d0e0f10111280ff', 'hex')
    const announceRes = await fetch(
      `${swarm.trackerUrl}?info_hash=${encodePercent(rawHash)}&peer_id=${encodePercent(rawPeer)}&port=6999&compact=1`
    )
    assert.equal(announceRes.status, 200)
    const trackerDict = bencodeDecode(Buffer.from(await announceRes.arrayBuffer()))
    assert.equal(trackerDict.complete, 1)
    assert.ok(Buffer.isBuffer(trackerDict.peers))
    assert.equal(trackerDict.peers.length % 6, 0)
    assert.equal(trackerDict.peers.readUInt16BE(4), swarm.seederPort)

    // Select middle file (index 1) spanning piece boundaries 1..3 via full magnet + ut_metadata.
    const leech = await swarm.createLeecher(fixture.magnet, { fileIdx: 1 })
    assert.equal(leech.infoHash, fixture.infoHash)
    assert.equal(leech.selectedFile.index, 1)
    assert.equal(leech.selectedFile.length, file1.length)
    assert.equal(leech.selectedFile.sha256, fixture.files[1].sha256)
    verifyByteSlices(leech.selectedFile.data, file1, 0)
    verifyByteSlices(leech.selectedFile.data.subarray(12_000, 30_000), file1, 12_000)

    await waitFor(() => swarm.stats(fixture.infoHash).connectedPeers === 0, {
      timeoutMs: 3_000,
      intervalMs: 25,
      label: 'seeder connectedPeers drop to 0'
    })
    const st = swarm.stats(fixture.infoHash)
    assert.ok(st.bytesUploaded >= file1.length)
    assert.ok(st.pieceRequests > 0)
    assert.ok(st.leecherDownloadedBytes >= file1.length)
  } finally {
    await swarm.close()
  }
})

test('mock-ecosystem.mjs: serves all endpoints, auth gates, Range 206/416, and counters', async () => {
  const eco = await startMockEcosystem({ rdToken: 'rd-secret', tbToken: 'tb-secret' })
  try {
    const hash = '0123456789abcdef0123456789abcdef01234567'
    const media = buildSyntheticMkv(32_768, 99)
    eco.registerCdnFile(`/cdn/${hash}`, media, 'video/x-matroska')
    eco.setTorrents([
      {
        imdbId: 'tt0903747',
        season: 1,
        episode: 1,
        title: 'Breaking.Bad.S01E01.1080p.WEB-DL',
        infoHash: hash,
        fileIdx: 0,
        sizeBytes: media.length,
        seeders: 42,
        trackers: ['http://127.0.0.1:9999/announce'],
        nzbUrl: '/nzb/breaking-bad-s01e01.nzb'
      }
    ])

    const cinCat = await fetch(`${eco.baseUrl}/cinemeta/catalog/movie/top.json`)
    assert.equal(cinCat.status, 200)
    assert.ok((await cinCat.json()).metas.length >= 1)

    const cinMeta = await fetch(`${eco.baseUrl}/cinemeta/meta/series/tt0903747.json`)
    assert.equal(cinMeta.status, 200)
    assert.equal((await cinMeta.json()).meta.id, 'tt0903747')

    const stManifest = await fetch(`${eco.baseUrl}/stremio/manifest.json`)
    assert.equal(stManifest.status, 200)
    const stStream = await fetch(
      `${eco.baseUrl}/stremio/stream/series/${encodeURIComponent('tt0903747:1:1')}.json`
    )
    assert.equal(stStream.status, 200)
    const stJson = await stStream.json()
    assert.equal(stJson.streams.length, 1)
    assert.equal(stJson.streams[0].infoHash, hash)

    const torzCaps = await fetch(`${eco.baseUrl}/torznab?t=caps`)
    assert.ok((await torzCaps.text()).includes('<caps'))
    const torzSearch = await fetch(
      `${eco.baseUrl}/torznab?t=tvsearch&imdbid=tt0903747&season=1&ep=1`
    )
    assert.ok((await torzSearch.text()).includes(hash))

    const newzCaps = await fetch(`${eco.baseUrl}/newznab?t=caps`)
    assert.ok((await newzCaps.text()).includes('<caps'))
    const newzSearch = await fetch(`${eco.baseUrl}/newznab?t=movie&imdbid=tt0903747`)
    assert.ok((await newzSearch.text()).includes('/nzb/breaking-bad-s01e01.nzb'))
    const nzbDoc = await fetch(`${eco.baseUrl}/nzb/breaking-bad-s01e01.nzb`)
    assert.ok((await nzbDoc.text()).includes('<nzb'))

    const zilPing = await fetch(`${eco.baseUrl}/zilean/healthchecks/ping`)
    assert.equal(await zilPing.text(), 'Healthy')
    const zilSearch = await fetch(
      `${eco.baseUrl}/zilean/dmm/filtered?ImdbId=tt0903747&Season=1&Episode=1`
    )
    assert.equal((await zilSearch.json())[0].info_hash, hash)

    const nyaa = await fetch(`${eco.baseUrl}/nyaa/?page=rss&c=1_2&f=0&q=Breaking`)
    assert.ok((await nyaa.text()).includes(hash))

    // Debrid auth + uncached vs cached flow.
    const rdUnauth = await fetch(`${eco.baseUrl}/rd/user`)
    assert.equal(rdUnauth.status, 401)
    const rdAuth = await fetch(`${eco.baseUrl}/rd/user`, {
      headers: { authorization: 'Bearer rd-secret' }
    })
    assert.equal(rdAuth.status, 200)

    const rdAdd1 = await fetch(`${eco.baseUrl}/rd/torrents/addMagnet`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer rd-secret',
        'content-type': 'application/x-www-form-urlencoded'
      },
      body: `magnet=magnet:?xt=urn:btih:${hash}`
    })
    const { id: rdUncachedId } = await rdAdd1.json()
    const rdInfo1 = await (
      await fetch(`${eco.baseUrl}/rd/torrents/info/${rdUncachedId}`, {
        headers: { authorization: 'Bearer rd-secret' }
      })
    ).json()
    assert.deepEqual(rdInfo1.links, [])

    eco.setDebridCached({ [hash]: true })
    const rdAdd2 = await fetch(`${eco.baseUrl}/rd/torrents/addMagnet`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer rd-secret',
        'content-type': 'application/x-www-form-urlencoded'
      },
      body: `magnet=magnet:?xt=urn:btih:${hash}`
    })
    const { id: rdCachedId } = await rdAdd2.json()
    const rdInfo2 = await (
      await fetch(`${eco.baseUrl}/rd/torrents/info/${rdCachedId}`, {
        headers: { authorization: 'Bearer rd-secret' }
      })
    ).json()
    assert.equal(rdInfo2.links.length, 1)

    const tbUnauth = await fetch(`${eco.baseUrl}/tb/user/me`)
    assert.equal(tbUnauth.status, 401)
    const tbCached = await (
      await fetch(`${eco.baseUrl}/tb/torrents/checkcached?hash=${hash}&format=object`, {
        headers: { authorization: 'Bearer tb-secret' }
      })
    ).json()
    assert.ok(tbCached.data[hash])

    // CDN HEAD / 206 / 416.
    const headRes = await fetch(`${eco.baseUrl}/cdn/${hash}`, { method: 'HEAD' })
    assert.equal(headRes.status, 200)
    assert.equal(Number(headRes.headers.get('content-length')), media.length)

    const partRes = await fetch(`${eco.baseUrl}/cdn/${hash}`, {
      headers: { range: 'bytes=1024-3071' }
    })
    assert.equal(partRes.status, 206)
    assert.equal(partRes.headers.get('content-range'), `bytes 1024-3071/${media.length}`)
    verifyByteSlices(Buffer.from(await partRes.arrayBuffer()), media, 1024)

    const badRange = await fetch(`${eco.baseUrl}/cdn/${hash}`, {
      headers: { range: `bytes=${media.length + 100}-` }
    })
    assert.equal(badRange.status, 416)

    assert.ok(eco.counts.cinemeta >= 2)
    assert.ok(eco.counts.totalExternalIndexers >= 7)
    assert.ok(eco.counts.rd >= 4)
    assert.ok(eco.counts.tb >= 2)
    assert.ok(eco.counts.cdn >= 3)

    eco.resetCounts()
    assert.equal(eco.counts.cinemeta, 0)
    assert.equal(eco.counts.totalExternalIndexers, 0)
    assert.equal(eco.counts.cdn, 0)
  } finally {
    await eco.close()
  }
})

test('relay-harness.mjs: temp dir, ports, testnet, relay boot, token gate, and clean teardown', async () => {
  let seenDir = ''
  await withTempDir((dir) => {
    seenDir = dir
    assert.equal(existsSync(dir), true)
  })
  assert.equal(existsSync(seenDir), false)

  const port = await freePort()
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535)

  const eco = await startMockEcosystem()
  const testnet = await startTestnet(2)
  const token = 'e2e-harness-token'
  const runtimes =
    process.env.PEARTUBE_E2E_RUNTIME === 'both'
      ? ['js', 'rust']
      : [process.env.PEARTUBE_E2E_RUNTIME === 'rust' ? 'rust' : 'js']

  try {
    for (const runtime of runtimes) {
      const relay = await startRelay({
        runtime,
        bootstrap: testnet.bootstrap,
        token,
        cinemetaUrl: `${eco.baseUrl}/cinemeta`
      })
      let closed = false
      try {
        assert.equal(relay.ready.msg, 'relay ready')
        assert.ok(relay.pid > 0)
        assert.equal(existsSync(relay.storageDir), true)

        const st = await relay.apiJson('/v1/status', { noAuth: true })
        assert.equal(st.status, 200)
        assert.equal(st.data.tokenRequired, true)

        const unauth = await relay.apiJson('/v1/external/config', { noAuth: true })
        assert.equal(unauth.status, 401)

        const cfg = await relay.apiJson('/v1/external/config')
        assert.equal(cfg.status, 200)
        assert.ok(cfg.data && typeof cfg.data === 'object')

        await relay.close()
        closed = true
        assert.equal(existsSync(relay.storageDir), false)
        assert.equal(isPidAlive(relay.pid), false)
      } finally {
        if (!closed) await relay.close()
      }
    }
  } finally {
    await testnet.close()
    await eco.close()
  }
})

test('cdp-browser.mjs: drives live relay Web UI with zero console or page errors', async () => {
  const relay = await startRelay({ runtime: 'js' })
  try {
    const browser = await launchBrowser()
    try {
      const page = await browser.openPage(relay.url, { token: relay.token })
      try {
        const title = await page.evalJs('document.title')
        assert.equal(title, 'PearTube')
        await page.waitForSelector('header.top', { visible: true })
        await page.waitForSelector('#srcInput', { visible: true })
        await page.type('#srcInput', 'Matrix', { clear: true })
        const val = await page.evalJs("document.querySelector('#srcInput').value")
        assert.equal(val, 'Matrix')
        assert.deepEqual(page.getErrors(), [])
        assert.ok(page.getRequests().some((r) => r.url.startsWith(relay.url)))
      } finally {
        await page.close()
      }
    } finally {
      await browser.close()
    }
  } finally {
    await relay.close()
  }
})

test('run.mjs: --help prints CLI options and exits cleanly', async () => {
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(HERE, 'run.mjs'), '--help'], {
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => {
      stdout += d
    })
    child.stderr.on('data', (d) => {
      stderr += d
    })
    child.once('error', reject)
    child.once('exit', (code) => resolve({ code, stdout, stderr }))
  })
  assert.equal(result.code, 0)
  assert.ok(result.stdout.includes('--tier='))
  assert.ok(result.stdout.includes('--runtime='))
})

test('local-torrent-swarm.mjs regression: malformed extended payload does not crash seeder and 0-byte torrent resolves', async () => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  try {
    const data = buildSyntheticMp4(20_000, 7)
    const fixture = swarm.addTorrentFixture({
      name: 'ValidAfterMalformed',
      files: [{ path: 'Valid.mp4', data }]
    })
    const emptyFixture = swarm.addTorrentFixture({
      name: 'EmptyTorrent',
      files: [{ path: 'empty.bin', data: Buffer.alloc(0) }]
    })

    const hs = Buffer.alloc(68)
    hs[0] = 19
    hs.write('BitTorrent protocol', 1, 19, 'ascii')
    hs[25] = 0x10
    Buffer.from(fixture.infoHash, 'hex').copy(hs, 28)
    randomBytes(20).copy(hs, 48)

    const badBody = Buffer.from('NOT_BENCODE', 'ascii')
    const badFrame = Buffer.alloc(6 + badBody.length)
    badFrame.writeUInt32BE(2 + badBody.length, 0)
    badFrame[4] = 20
    badFrame[5] = 0
    badBody.copy(badFrame, 6)

    await new Promise((resolve, reject) => {
      const sock = createConnection({ host: '127.0.0.1', port: swarm.seederPort }, () => {
        sock.write(Buffer.concat([hs, badFrame]))
      })
      sock.resume()
      const timer = setTimeout(() => {
        sock.destroy()
        reject(new Error('Expected seeder to close malformed peer socket'))
      }, 2_000)
      sock.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
      sock.once('error', () => {})
    })

    const leech = await swarm.createLeecher(fixture.magnet, { fileIdx: 0 })
    assert.equal(leech.selectedFile.sha256, fixture.files[0].sha256)
    verifyByteSlices(leech.selectedFile.data, data, 0)

    const emptyLeech = await swarm.createLeecher(emptyFixture.magnet, { timeoutMs: 3_000 })
    assert.equal(emptyLeech.selectedFile.length, 0)
    assert.equal(emptyLeech.selectedFile.data.length, 0)
    assert.equal(emptyLeech.selectedFile.sha256, emptyFixture.files[0].sha256)
  } finally {
    await swarm.close()
  }
})

test('mock-ecosystem.mjs regression: strict episode filter, malformed Stremio 400, uncached TB 404, empty Newznab', async () => {
  const eco = await startMockEcosystem({ tbToken: 'tb-secret' })
  try {
    const h1 = '1111111111111111111111111111111111111111'
    const h2 = '2222222222222222222222222222222222222222'
    eco.setTorrents([
      { imdbId: 'tt0903747', season: 1, episode: 1, infoHash: h1, title: 'Ep1' },
      { infoHash: h2, title: 'Generic.Movie.2024' }
    ])

    const stRes = await fetch(`${eco.baseUrl}/stremio/stream/series/tt0903747%3A1%3A1.json`)
    assert.equal(stRes.status, 200)
    const stJson = await stRes.json()
    assert.equal(stJson.streams.length, 1)
    assert.equal(stJson.streams[0].infoHash, h1)

    const torzRes = await fetch(`${eco.baseUrl}/torznab?t=tvsearch&imdbid=tt0903747&season=1&ep=1`)
    assert.equal(torzRes.status, 200)
    const torzXml = await torzRes.text()
    assert.equal(torzXml.includes(h1), true)
    assert.equal(torzXml.includes(h2), false)

    const badStRes = await fetch(`${eco.baseUrl}/stremio/stream/series/%ZZ.json`)
    assert.equal(badStRes.status, 400)
    const badStJson = await badStRes.json()
    assert.equal(badStJson.error, 'invalid_stream_id')

    const tbCreate = await fetch(`${eco.baseUrl}/tb/torrents/createtorrent`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer tb-secret',
        'content-type': 'application/x-www-form-urlencoded'
      },
      body: `magnet=magnet:?xt=urn:btih:${h2}`
    })
    assert.equal(tbCreate.status, 200)
    const tbTid = (await tbCreate.json()).data.torrent_id
    const tbDl = await fetch(`${eco.baseUrl}/tb/torrents/requestdl?torrent_id=${tbTid}`, {
      headers: { authorization: 'Bearer tb-secret' }
    })
    assert.equal(tbDl.status, 404)
    const tbDlJson = await tbDl.json()
    assert.equal(tbDlJson.success, false)
    assert.equal(tbDlJson.detail, 'torrent_not_cached')

    eco.setTorrents([])
    const newzEmptyRes = await fetch(`${eco.baseUrl}/newznab?t=search&q=anything`)
    assert.equal(newzEmptyRes.status, 200)
    const newzEmptyXml = await newzEmptyRes.text()
    assert.equal(/<item\b/i.test(newzEmptyXml), false)
  } finally {
    await eco.close()
  }
})

test('cdp-browser.mjs & relay-harness.mjs regression: reject pending CDP RPC on close and honour AbortSignal in apiJson', async () => {
  const relay = await startRelay({ runtime: 'js' })
  try {
    await assert.rejects(
      () => relay.apiJson('/v1/status', { signal: AbortSignal.abort() }),
      (err) => err && err.name === 'AbortError'
    )

    const browser = await launchBrowser()
    try {
      const page = await browser.openPage(relay.url, { token: relay.token })
      assert.equal(await page.evalJs('1 + 1'), 2)
      const stuckRpc = page.evalJs('new Promise(() => {})')
      const rejection = assert.rejects(stuckRpc, /CDP WebSocket/)
      await new Promise((resolve) => setTimeout(resolve, 25))
      await browser.close()
      await rejection
    } finally {
      await browser.close()
    }
  } finally {
    await relay.close()
  }
})
