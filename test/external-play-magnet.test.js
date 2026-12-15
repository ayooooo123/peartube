import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createExternalStreaming } from '../src/external/manager.js'
import { createApi } from '../src/http.js'

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve(`http://127.0.0.1:${server.address().port}`)
    })
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })
}

// The apps build the copyable magnet link of the playing release from the play reply,
// so the reply candidate must carry the info hash and the public (sanitized) trackers.
test('external play reply candidate carries infoHash and only public trackers', async (t) => {
  const hash = 'b'.repeat(40)
  let ecoUrl = ''
  const mockEco = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const json = (body) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (u.pathname === '/stremio/stream/movie/tt0133093.json') {
      return json({
        streams: [
          {
            title: 'The.Matrix.1999.1080p.BluRay.x264.mkv\n24 KB',
            infoHash: hash.toUpperCase(),
            sources: [
              'tracker:udp://tracker.example.org:1337/announce',
              'tracker:https://private.example.net/announce?passkey=secret'
            ]
          }
        ]
      })
    }
    if (u.pathname === '/tb/torrents/checkcached')
      return json({ success: true, data: { [hash]: { name: 'Matrix.mkv' } } })
    if (u.pathname === '/tb/torrents/createtorrent')
      return json({ success: true, data: { torrent_id: 7 } })
    if (u.pathname === '/tb/torrents/mylist') {
      return json({
        success: true,
        data: {
          id: 7,
          name: 'The.Matrix.1999.1080p.mkv',
          size: 1024,
          download_present: true,
          download_state: 'cached',
          files: [{ id: 0, name: 'The.Matrix.1999.1080p.mkv', size: 1024 }]
        }
      })
    }
    if (u.pathname === '/tb/torrents/requestdl')
      return json({ success: true, data: `${ecoUrl}/cdn/file` })
    res.writeHead(404)
    res.end()
  })
  ecoUrl = await listen(mockEco)
  t.after(() => closeServer(mockEco))

  const dir = mkdtempSync(join(tmpdir(), 'peartube-ext-magnet-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const external = createExternalStreaming({ storage: dir, allowPrivateUrls: true })
  t.after(() => external.close())
  await external.updateConfig({
    debrid: [
      {
        id: 'tb1',
        type: 'torbox',
        name: 'TorBox',
        apiKey: 'tb-key',
        baseUrl: `${ecoUrl}/tb`,
        enabled: true
      }
    ],
    indexers: [
      {
        id: 'st1',
        type: 'stremio',
        name: 'MockStremio',
        url: `${ecoUrl}/stremio/manifest.json`,
        enabled: true
      }
    ]
  })

  const api = createApi({ external })
  const apiUrl = await listen(api)
  t.after(() => closeServer(api))

  const playRes = await fetch(`${apiUrl}/v1/external/play`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix', year: 1999 })
  })
  assert.equal(playRes.status, 200)
  const play = await playRes.json()
  assert.equal(play.candidate.infoHash, hash)
  assert.deepEqual(play.candidate.trackers, ['udp://tracker.example.org:1337/announce'])
  assert.equal(play.candidate.magnet, undefined)
})
