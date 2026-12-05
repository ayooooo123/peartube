import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { resolveWithDebrid } from '../src/external/debrid.js'

function startMockTorbox(files) {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      res.setHeader('content-type', 'application/json')
      if (url.pathname === '/torrents/createtorrent') {
        res.end(JSON.stringify({ success: true, data: { torrent_id: 42 } }))
        return
      }
      if (url.pathname === '/torrents/mylist') {
        res.end(
          JSON.stringify({
            success: true,
            data: { id: 42, download_present: true, files }
          })
        )
        return
      }
      if (url.pathname === '/torrents/requestdl') {
        const fid = url.searchParams.get('file_id')
        res.end(JSON.stringify({ success: true, data: `https://cdn.example.invalid/file/${fid}` }))
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ detail: 'not found' }))
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done))
      })
    })
  })
}

test('resolveWithDebrid rejects misaligned fileIdx pointing to Sample.mkv or tiny bonus clip', async () => {
  const movieFiles = [
    {
      id: 10,
      name: 'Superman.2025.Hybrid.2160p.WEB-DL.DV.HDR.DDP5.1.Atmos.H265-AOC/Superman.2025.Hybrid.2160p.WEB-DL.DV.HDR.DDP5.1.Atmos.H265-AOC.mkv',
      size: 24_492_051_005
    },
    {
      id: 11,
      name: 'Superman.2025.Hybrid.2160p.WEB-DL.DV.HDR.DDP5.1.Atmos.H265-AOC/Sample.mkv',
      size: 373_794_299
    },
    {
      id: 12,
      name: 'Superman.2025.Hybrid.2160p.WEB-DL.DV.HDR.DDP5.1.Atmos.H265-AOC/Bonus/MakingOf.mkv',
      size: 350_000_000
    }
  ]
  const srv = await startMockTorbox(movieFiles)
  try {
    const providers = [
      { id: 'tb', type: 'torbox', apiKey: 'k', baseUrl: srv.baseUrl, enabled: true }
    ]
    const hash = 'da4fc99a1204b3e505129668216adb42af37bec3'

    const withName = await resolveWithDebrid(
      providers,
      {
        infoHash: hash,
        title: 'Superman.2025.Hybrid.2160p.WEB-DL.DV.HDR.DDP5.1.Atmos.H265-AOC.mkv',
        filename: 'Superman.2025.Hybrid.2160p.WEB-DL.DV.HDR.DDP5.1.Atmos.H265-AOC.mkv',
        fileIdx: 1,
        sizeBytes: 24_492_051_005
      },
      {},
      { allowPrivate: true, allowSend: () => true }
    )
    assert.equal(withName.url, 'https://cdn.example.invalid/file/10')
    assert.equal(withName.sizeBytes, 24_492_051_005)

    const noNameBonus = await resolveWithDebrid(
      providers,
      { infoHash: hash, title: 'Superman 2025', fileIdx: 2, sizeBytes: 24_492_051_005 },
      {},
      { allowPrivate: true, allowSend: () => true }
    )
    assert.equal(noNameBonus.url, 'https://cdn.example.invalid/file/10')
  } finally {
    await srv.close()
  }
})

test('resolveWithDebrid rejects misaligned fileIdx pointing to wrong episode in season pack', async () => {
  const packFiles = [
    { id: 20, name: 'Show.S02E06.1080p.mkv', size: 2_000_000_000 },
    { id: 21, name: 'Show.S02E05.1080p.mkv', size: 1_800_000_000 }
  ]
  const srv = await startMockTorbox(packFiles)
  try {
    const providers = [
      { id: 'tb', type: 'torbox', apiKey: 'k', baseUrl: srv.baseUrl, enabled: true }
    ]
    const picked = await resolveWithDebrid(
      providers,
      { infoHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', title: 'Show S02E05', fileIdx: 0 },
      { season: 2, episode: 5 },
      { allowPrivate: true, allowSend: () => true }
    )
    assert.equal(picked.url, 'https://cdn.example.invalid/file/21')
  } finally {
    await srv.close()
  }
})
