import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeSoulseekCandidates } from '../src/providers/soulseek.js'
import { rankCandidates } from '../src/external/release-parser.js'

test('Soulseek and release ranking tie-breakers use deterministic case-insensitive UTF-16 order without localeCompare', () => {
  // Under CLDR localeCompare, "a.flac" < "á.flac" < "ab.flac" < "b.flac" and "_x.flac" < "(x).flac",
  // whereas deterministic case-insensitive UTF-16 order puts "(" (40) < "_" (95) < "A" < "a" < "ab" < "b" < "á" (225).
  const names = ['á.flac', 'b.flac', 'a.flac', 'ab.flac', '_x.flac', '(x).flac', 'A.flac']
  const hits = names.map((filename) => ({
    username: 'peer',
    filename,
    size: 1000,
    slots: true,
    queue: 0,
    bitrate: 320,
    bit_depth: 16,
    sample_rate: 44100
  }))
  const ranked = normalizeSoulseekCandidates(hits, 50).map((c) => c.filename)
  assert.deepEqual(ranked, [
    '(x).flac',
    '_x.flac',
    'A.flac',
    'a.flac',
    'ab.flac',
    'b.flac',
    'á.flac'
  ])

  const releases = rankCandidates(
    names.map((title) => ({ title, seeders: 10, sizeBytes: 1_000_000_000 })),
    {}
  ).map((c) => c.title)
  assert.deepEqual(releases, [
    '(x).flac',
    '_x.flac',
    'A.flac',
    'a.flac',
    'ab.flac',
    'b.flac',
    'á.flac'
  ])
})
