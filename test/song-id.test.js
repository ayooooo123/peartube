import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import vm from 'node:vm'
import { page } from '../src/ui.js'

const MODULE = new URL('../src/song-id.js', import.meta.url)
const VECTORS = new URL('../spec/song-id-vectors.json', import.meta.url)

// The rule lives in one module that the web page embeds; every client reads the same vectors.
async function rule() {
  // The old relay also has a browser loader. Exercise it with a real legacy
  // record before accessing the shared vectors that ship with the new rule.
  const helpers = page.slice(page.indexOf('function fold('), page.indexOf('function mergeAlbums'))
  const loader = page.slice(page.indexOf('const LIKED_KEY'), page.indexOf('function saveLiked'))
  const saved = [{ id: 'song:test band|dawn', artist: 'Test Band', title: 'Dawn' }]
  const id = vm.runInNewContext(helpers + loader + '\nloadLiked(); likedMap.keys().next().value', {
    S: {},
    localStorage: { getItem: () => JSON.stringify(saved) }
  })
  assert.equal(id, 'sig:test band|dawn', 'the page loads a legacy like under its shared id')
  assert.ok(existsSync(VECTORS), 'spec/song-id-vectors.json holds the cases every client reads')
  assert.ok(existsSync(MODULE), 'src/song-id.js holds the song id rule the web page embeds')
  return { ...(await import(MODULE.href)), vectors: JSON.parse(readFileSync(VECTORS, 'utf8')) }
}

test('song ids match the shared vectors every client reads', async () => {
  const { songId, vectors } = await rule()
  for (const v of vectors.ids) assert.equal(songId(v), v.id, v.case)
})

test('likes stored under an older id rule move to the current id', async () => {
  const { likedSongId, vectors } = await rule()
  for (const m of vectors.migrations) assert.equal(likedSongId(m.stored), m.id, m.case)
})
