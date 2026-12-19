import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { likedSongId, songId } from '../src/song-id.js'

const vectors = JSON.parse(
  readFileSync(new URL('../spec/song-id-vectors.json', import.meta.url), 'utf8')
)

test('song ids match the shared vectors every client reads', () => {
  for (const v of vectors.ids) assert.equal(songId(v), v.id, v.case)
})

test('likes stored under an older id rule move to the current id', () => {
  for (const m of vectors.migrations) assert.equal(likedSongId(m.stored), m.id, m.case)
})
