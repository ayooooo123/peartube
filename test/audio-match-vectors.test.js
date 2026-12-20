import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

function readText(relPath) {
  const full = join(ROOT, relPath)
  assert.ok(existsSync(full), `expected ${relPath} to exist`)
  return readFileSync(full, 'utf8')
}

function readVectors() {
  return JSON.parse(readText('spec/audio-match-vectors.json'))
}

// Dynamic import after an existence check: scripts/ci-proof.mjs runs this test on main, where
// the module is missing, and it must fail there by assertion.
async function loadMatcher() {
  const full = join(ROOT, 'spec/audio-match.js')
  assert.ok(existsSync(full), 'expected spec/audio-match.js to exist')
  return import(pathToFileURL(full).href)
}

function tralbumHtml(tralbum) {
  const attr = JSON.stringify(tralbum).replaceAll('&', '&amp;').replaceAll('"', '&quot;')
  return `<html><script data-tralbum="${attr}"></script></html>`
}

test('audio match vectors: isStrongTrackMatch', async () => {
  const { isStrongTrackMatch } = await loadMatcher()
  const mismatches = []
  for (const c of readVectors().match) {
    const got = isStrongTrackMatch(c)
    if (got !== c.match) mismatches.push({ name: c.name, got, want: c.match })
  }
  assert.deepEqual(mismatches, [])
})

test('audio match vectors: parseBandcampTralbumStream', async () => {
  const { parseBandcampTralbumStream } = await loadMatcher()
  const mismatches = []
  for (const c of readVectors().tralbum) {
    const got = parseBandcampTralbumStream(tralbumHtml(c.tralbum), c)?.streamUrl ?? null
    if (got !== c.streamUrl) mismatches.push({ name: c.name, got, want: c.streamUrl })
  }
  assert.deepEqual(mismatches, [])
})

test('audio match vectors: ubitInfoMatches', async () => {
  const { ubitInfoMatches } = await loadMatcher()
  const mismatches = []
  for (const c of readVectors().ubit) {
    const got = ubitInfoMatches(c.info, c)
    if (got !== c.match) mismatches.push({ name: c.name, got, want: c.match })
  }
  assert.deepEqual(mismatches, [])
})
