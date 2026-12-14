import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'
import { createEmbeddedTorrentResolver } from '../src/external/embedded-torrent.js'
import * as safeDirScan from '../src/node/safe-dir-scan.js'
import { createNodeMethods } from '../worklet/node-methods.js'

test(
  'clearCache reclaims meta disk caches, idle torrent-cache, and idle work dirs without touching staging or symlinks',
  { timeout: 60_000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'peartube-clear-aux-'))
    const storage = join(temp, 'node')
    const outside = join(temp, 'outside')
    mkdirSync(storage, { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'keep.bin'), randomBytes(16 * 1024))

    let node = null
    t.after(async () => {
      await node?.close().catch(() => {})
      rmSync(temp, { recursive: true, force: true })
    })

    node = await createNode({ storage, bootstrap: [] })

    // Populate node meta disk caches (card + art with a valid minimal 1x1 PNG IHDR)
    const validPng1x1 = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082',
      'hex'
    )
    const cached = node.meta.cacheLocal({
      id: 'imdb:tt9912345',
      kind: 'movie',
      title: 'Cache Test Film',
      year: 2026,
      posterBytes: validPng1x1
    })
    assert.ok(cached.posterHash, 'poster art cached on disk')
    assert.ok(
      existsSync(join(storage, 'art-cache', `${cached.posterHash}.art`)),
      'art-cache file created'
    )

    // Populate torrent-cache, idle *-work dirs, and staging (which must survive)
    const torrentDir = join(storage, 'torrent-cache')
    const ytWork = join(storage, 'youtube-work')
    const rumbleWork = join(storage, 'rumble-work')
    const stagingDir = join(storage, 'staging')
    mkdirSync(torrentDir, { recursive: true })
    mkdirSync(ytWork, { recursive: true })
    mkdirSync(rumbleWork, { recursive: true })
    mkdirSync(stagingDir, { recursive: true })
    writeFileSync(join(torrentDir, 'piece-0.bin'), randomBytes(64 * 1024))
    symlinkSync(outside, join(torrentDir, 'escape-link'))
    writeFileSync(join(ytWork, 'abandoned.part'), randomBytes(32 * 1024))
    writeFileSync(join(rumbleWork, 'abandoned.ts'), randomBytes(16 * 1024))
    writeFileSync(join(stagingDir, 'user-download.mkv'), randomBytes(24 * 1024))

    // Embedded torrent resolver clears idle torrent-cache without following symlinks
    const resolver = createEmbeddedTorrentResolver({
      storage,
      getConfig: () => ({ enabled: true })
    })
    let activeJobs = [{ jobId: 'j1', status: 'transferring' }]
    const methods = createNodeMethods({
      current: async () => node,
      send: () => {},
      update: () => {},
      withDownload: (x) => x,
      getPeerApi: () => ({
        storage,
        state: { mirror: { listProviderJobs: () => activeJobs } },
        external: { clearCache: () => resolver.clearCache() }
      }),
      ensureCast: async () => null,
      castOnLan: async () => null,
      getStorageContext: () => ({})
    })

    // While a provider save job runs, work dirs stay protected, while torrent-cache and meta caches clear.
    const firstClear = await methods.clearCache({ key: null })
    assert.ok(
      firstClear.reclaimedBytes >= 64 * 1024,
      `expected torrent+meta bytes reclaimed, got ${firstClear.reclaimedBytes}`
    )
    assert.equal(
      existsSync(join(storage, 'art-cache', `${cached.posterHash}.art`)),
      false,
      'art-cache file removed'
    )
    assert.equal(
      existsSync(join(torrentDir, 'piece-0.bin')),
      false,
      'idle torrent-cache file removed'
    )
    assert.equal(
      existsSync(join(outside, 'keep.bin')),
      true,
      'symlink target outside torrent-cache untouched'
    )
    assert.equal(
      existsSync(join(ytWork, 'abandoned.part')),
      true,
      'active provider save protects youtube-work'
    )
    assert.equal(existsSync(join(stagingDir, 'user-download.mkv')), true, 'staging file preserved')

    // Once provider save jobs are idle, clearCache reclaims abandoned work dirs too.
    activeJobs = []
    const secondClear = await methods.clearCache({ key: null })
    assert.ok(
      secondClear.reclaimedBytes >= 48 * 1024,
      `expected idle work dirs reclaimed, got ${secondClear.reclaimedBytes}`
    )
    assert.equal(existsSync(join(ytWork, 'abandoned.part')), false, 'idle youtube-work cleared')
    assert.equal(existsSync(join(rumbleWork, 'abandoned.ts')), false, 'idle rumble-work cleared')
    assert.equal(
      existsSync(join(stagingDir, 'user-download.mkv')),
      true,
      'staging file still preserved'
    )

    // purgeDirContentsSafe refuses a symlinked root dir
    assert.equal(
      typeof safeDirScan.purgeDirContentsSafe,
      'function',
      'purgeDirContentsSafe exported'
    )
    const linkRoot = join(temp, 'link-root')
    symlinkSync(outside, linkRoot)
    assert.equal(safeDirScan.purgeDirContentsSafe(linkRoot), 0)
    assert.equal(existsSync(join(outside, 'keep.bin')), true)
  }
)
