import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MANIFESTS = [
  'android/native/Cargo.toml',
  'desktop/Cargo.toml',
  'ios/native/Cargo.toml',
  'web/Cargo.toml'
]

function extractMediaRevs (tomlText, relPath) {
  const revs = new Set()
  for (const line of tomlText.split('\n')) {
    if (!/^(player|codecs|audio-trim)\s*=/.test(line.trim())) continue
    assert.ok(
      !line.includes('path ='),
      `${relPath} must not commit a local path pin for peartube-media (run python3 sync-player.py): ${line.trim()}`
    )
    const m = /https:\/\/github\.com\/ayooooo123\/peartube-media",\s*rev\s*=\s*"([0-9a-f]{40})"/.exec(line)
    assert.ok(m, `${relPath} must pin peartube-media to a full 40-char rev: ${line.trim()}`)
    revs.add(m[1])
  }
  assert.ok(revs.size >= 1, `${relPath} must declare at least one peartube-media dependency`)
  return [...revs]
}

test('all platform Cargo manifests and lockfiles pin the exact same peartube-media revision', () => {
  const byManifest = {}
  const allRevs = new Set()
  for (const rel of MANIFESTS) {
    const revs = extractMediaRevs(readFileSync(join(root, rel), 'utf8'), rel)
    assert.equal(revs.length, 1, `${rel} pins conflicting peartube-media revs: ${revs.join(', ')}`)
    byManifest[rel] = revs[0]
    allRevs.add(revs[0])
  }
  assert.equal(
    allRevs.size,
    1,
    `peartube-media rev drifted across platform manifests (run python3 sync-player.py): ${JSON.stringify(byManifest)}`
  )
  const expectedRev = [...allRevs][0]

  for (const rel of MANIFESTS) {
    const lockRel = rel.replace(/Cargo\.toml$/, 'Cargo.lock')
    const lockText = readFileSync(join(root, lockRel), 'utf8')
    const lockRevs = new Set(
      [...lockText.matchAll(/git\+https:\/\/github\.com\/ayooooo123\/peartube-media\?rev=([0-9a-f]{40})/g)].map(m => m[1])
    )
    assert.deepEqual(
      [...lockRevs],
      [expectedRev],
      `${lockRel} must match manifest peartube-media rev ${expectedRev} (got ${[...lockRevs].join(', ')})`
    )
  }
})
