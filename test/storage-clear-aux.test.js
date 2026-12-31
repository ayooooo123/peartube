import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'
import { createExternalStreaming } from '../src/external/manager.js'
import * as safeDirScan from '../src/node/safe-dir-scan.js'
import { createNodeMethods } from '../worklet/node-methods.js'
import { createYoutubePlugin } from '../src/providers/youtube.js'
import { createRumblePlugin } from '../src/providers/rumble.js'
import { createSoundcloudPlugin } from '../src/providers/soundcloud.js'

// Clear Cache leaves the work folders alone, so the next start must empty them.
for (const [name, create] of [
  ['youtube', createYoutubePlugin],
  ['rumble', createRumblePlugin],
  ['soundcloud', createSoundcloudPlugin]
]) {
  test(`the ${name} provider removes a half-written save when it starts`, async (t) => {
    const storage = mkdtempSync(join(tmpdir(), 'pt-work-start-'))
    t.after(() => rmSync(storage, { recursive: true, force: true }))
    const job = join(storage, `${name}-work`, 'job-1')
    mkdirSync(job, { recursive: true })
    writeFileSync(join(job, 'abandoned.part'), 'x')
    const plugin = create({ storage, download: async () => {}, info: async () => ({}) })
    t.after(() => plugin.close?.())
    assert.equal(existsSync(job), false)
  })
}

test(
  'clearCache empties the torrent cache and leaves artwork, work folders, staging and symlinks alone',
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

    // A work folder can hold a half-written save.
    const torrentDir = join(storage, 'torrent-cache')
    const ytWork = join(storage, 'youtube-work')
    const rumbleWork = join(storage, 'rumble-work')
    const soundcloudWork = join(storage, 'soundcloud-work')
    const stagingDir = join(storage, 'staging')
    mkdirSync(torrentDir, { recursive: true })
    mkdirSync(ytWork, { recursive: true })
    mkdirSync(rumbleWork, { recursive: true })
    mkdirSync(soundcloudWork, { recursive: true })
    mkdirSync(stagingDir, { recursive: true })
    writeFileSync(join(torrentDir, 'piece-0.bin'), randomBytes(64 * 1024))
    symlinkSync(outside, join(torrentDir, 'escape-link'))
    writeFileSync(join(ytWork, 'abandoned.part'), randomBytes(32 * 1024))
    writeFileSync(join(rumbleWork, 'abandoned.ts'), randomBytes(16 * 1024))
    writeFileSync(join(soundcloudWork, 'abandoned.mp3'), randomBytes(16 * 1024))
    writeFileSync(join(stagingDir, 'user-download.mkv'), randomBytes(24 * 1024))

    const external = createExternalStreaming({
      storage,
      getNode: () => node,
      embeddedTorrent: true
    })
    await external.applyNodeState()
    t.after(() => external.close())
    const methods = createNodeMethods({
      current: async () => node,
      send: () => {},
      update: () => {},
      withDownload: (x) => x,
      getPeerApi: () => ({ storage, external, state: {} }),
      ensureCast: async () => null,
      castOnLan: async () => null,
      getStorageContext: () => ({})
    })

    const firstClear = await methods.clearCache({ key: null })
    assert.ok(
      firstClear.reclaimedBytes >= 64 * 1024,
      `expected torrent bytes reclaimed, got ${firstClear.reclaimedBytes}`
    )
    assert.equal(
      existsSync(join(storage, 'art-cache', `${cached.posterHash}.art`)),
      true,
      'artwork stays'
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
    assert.ok(existsSync(join(ytWork, 'abandoned.part')), 'a half-written save stays')
    assert.ok(existsSync(join(rumbleWork, 'abandoned.ts')), 'a half-written save stays')
    assert.ok(existsSync(join(soundcloudWork, 'abandoned.mp3')), 'a half-written save stays')
    assert.equal(existsSync(join(stagingDir, 'user-download.mkv')), true, 'staging file preserved')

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
