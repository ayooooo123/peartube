import assert from 'node:assert/strict'
import test from 'node:test'
import { pickBestVideoFile } from '../src/external/debrid.js'

test('pickBestVideoFile rejects misaligned fileIdx pointing to Sample.mkv or tiny bonus clip', () => {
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

  const withName = pickBestVideoFile(movieFiles, {
    fileIdx: 1,
    filename: 'Superman.2025.Hybrid.2160p.WEB-DL.DV.HDR.DDP5.1.Atmos.H265-AOC.mkv',
    expectedSize: 24_492_051_005
  })
  assert.equal(withName.id, 10)

  const noNameSample = pickBestVideoFile(movieFiles, { fileIdx: 1 })
  assert.equal(noNameSample.id, 10)

  const noNameBonus = pickBestVideoFile(movieFiles, { fileIdx: 2 })
  assert.equal(noNameBonus.id, 10)
})

test('pickBestVideoFile rejects misaligned fileIdx pointing to wrong episode in season pack', () => {
  const packFiles = [
    { id: 20, name: 'Show.S02E06.1080p.mkv', size: 2_000_000_000 },
    { id: 21, name: 'Show.S02E05.1080p.mkv', size: 1_800_000_000 }
  ]
  const picked = pickBestVideoFile(packFiles, { fileIdx: 0, season: 2, episode: 5 })
  assert.equal(picked.id, 21)
})
