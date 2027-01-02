import assert from 'node:assert/strict'
import test from 'node:test'
import { createTitleSuggestions } from '../web/assets/ui-title-suggestions.js'

test('title suggestions preserve accents and resolve initials against complete library artists', () => {
  const { ytCleanTitle, ytSuggest } = createTitleSuggestions({
    fold: (text) => text.toLowerCase(),
    libraryTiles: () => [{ kind: 'album', artist: 'System of a Down' }],
    ytFull: () => true
  })
  assert.equal(ytCleanTitle('Cafe\u0301 S\u0332y\u1ab0s\u1dc0t\u20d0e\ufe20m'), 'Café System')
  const suggest = (title) => ytSuggest([{ videoId: 'one', title }], []).artist
  assert.equal(suggest('SOAD - Mezmerize'), 'System of a Down')
  assert.equal(suggest('SOA - Mezmerize'), '')
})
