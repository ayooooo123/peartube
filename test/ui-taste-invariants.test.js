import test from 'node:test'
import assert from 'node:assert/strict'
import { page } from '../src/ui.js'

const wordCount = (text) =>
  String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length

test('relay UI hints stay within the 12-word taste gate', () => {
  const staticHints = [...page.matchAll(/<[^>]*\bclass="[^"]*\bhint\b[^"]*"[^>]*>([^<]+)</g)]
  assert.ok(staticHints.length > 0, 'page renders static .hint elements')
  for (const [, raw] of staticHints) {
    const text = raw.replace(/&amp;/g, '&').trim()
    assert.ok(wordCount(text) <= 12, `static hint exceeds 12 words (${wordCount(text)}): ${text}`)
  }

  for (const [label, re] of [
    ['pairSummary default', /\$\('pairSummary'\)\.textContent = '([^']+)'/g],
    [
      'vaultSummary unconfigured',
      /\$\('vaultSummary'\)\.textContent = !vlt\.configured\s*\?\s*'([^']+)'/g
    ],
    [
      'metaSettings empty',
      /h\('div', \{ class: 'hint', style: 'margin-top:10px' \}, ms \? '([^']+)'/g
    ]
  ]) {
    const matches = [...page.matchAll(re)]
    assert.ok(matches.length > 0, `expected ${label} hint in src/ui.js`)
    for (const [, text] of matches) {
      assert.ok(wordCount(text) <= 12, `${label} exceeds 12 words (${wordCount(text)}): ${text}`)
    }
  }
})

test('Settings BitTorrent numeric inputs carry placeholder examples', () => {
  for (const id of ['extTorrentCacheMb', 'extTorrentUploadKbps', 'extTorrentRatio']) {
    const re = new RegExp(`id: '${id}'[^\\n]*placeholder: '[^']+'`)
    assert.match(page, re, `${id} input declares a placeholder example`)
  }
})

test('Settings status meta lines wrap cleanly on narrow viewports', () => {
  assert.match(
    page,
    /h\('div', \{ class: 'meta wrap', style: 'margin:8px 0 10px' \}, 'Peer metadata mesh: '/,
    'peer metadata mesh status uses .meta.wrap'
  )
  assert.match(
    page,
    /h\('div', \{ class: 'info', style: 'min-width:0;max-width:100%' \},\s*h\('div', \{ class: 'name' \}, 'BitTorrent & P2P Magnet Index'\),\s*h\('div', \{ class: 'meta wrap' \}, btStats\)\)/,
    'BitTorrent status line wraps inside a bounded flex container'
  )
  assert.match(
    page,
    /h\('div', \{ class: 'meta wrap', style: 'margin-bottom:8px' \}, summary \|\| 'Not configured'\)/,
    'external providers summary uses .meta.wrap'
  )
})

test('Search idle copy stays within the 12-word taste gate', () => {
  const idleMatches = [...page.matchAll(/h\('p', \{ class: 'find-idle' \}, '([^']+)'\)/g)]
  assert.ok(idleMatches.length > 0, 'expected Search idle .find-idle paragraph in src/ui.js')
  for (const [, text] of idleMatches) {
    assert.ok(
      wordCount(text) <= 12,
      `Search idle hint exceeds 12 words (${wordCount(text)}): ${text}`
    )
  }
})

test('Search source hints stay within the 12-word taste gate', () => {
  const srcHintMatch = page.match(/\$\('srcHint'\)\.textContent = ([\s\S]*?)\n  const notes =/)
  assert.ok(srcHintMatch, 'expected renderSourceChips #srcHint assignment in src/ui.js')
  const evalHint = new Function(
    'on',
    'here',
    'usable',
    'slskNeedsSetup',
    'sourceLabel',
    'sourceState',
    'relaysOn',
    `return (${srcHintMatch[1]})`
  )
  const labels = {
    soulseek: 'Soulseek',
    youtube: 'YouTube',
    soundcloud: 'SoundCloud',
    rumble: 'Rumble'
  }
  const sourceLabel = (n) => labels[n] || n
  const scenarios = [
    [
      'soulseek + youtube',
      ['soulseek', 'youtube'],
      ['soulseek', 'youtube'],
      ['soulseek', 'youtube'],
      false,
      false
    ],
    [
      'youtube + soundcloud + rumble (slsk setup)',
      ['youtube', 'soundcloud', 'rumble'],
      ['soulseek', 'youtube', 'soundcloud', 'rumble'],
      ['youtube', 'soundcloud', 'rumble'],
      true,
      false
    ],
    ['youtube only (slsk setup)', ['youtube'], ['soulseek', 'youtube'], ['youtube'], true, false],
    ['youtube only', ['youtube'], ['youtube'], ['youtube'], false, false],
    ['soulseek only', ['soulseek'], ['soulseek'], ['soulseek'], false, false],
    ['soundcloud only', ['soundcloud'], ['soundcloud'], ['soundcloud'], false, false],
    ['rumble only', ['rumble'], ['rumble'], ['rumble'], false, false],
    ['relays only', [], ['youtube'], ['youtube'], false, true],
    ['none enabled with usable', [], ['youtube'], ['youtube'], false, false],
    ['soulseek setup fallback', [], ['soulseek'], [], true, false],
    ['no sources available', [], [], [], false, false]
  ]
  for (const [label, on, here, usable, slskNeedsSetup, relays] of scenarios) {
    const sourceState = (n) => ({
      state: n === 'soulseek' && slskNeedsSetup ? 'setup' : on.includes(n) ? 'on' : 'off'
    })
    const text = evalHint(on, here, usable, slskNeedsSetup, sourceLabel, sourceState, () => relays)
    assert.ok(
      typeof text === 'string' && text.length > 0,
      `#srcHint returned non-empty string for ${label}`
    )
    assert.ok(
      wordCount(text) <= 12,
      `#srcHint (${label}) exceeds 12 words (${wordCount(text)}): ${text}`
    )
  }
})

test('computeDetailSignature changes when a track alternate copy is removed', () => {
  const fnMatch = page.match(/function computeDetailSignature \(\) \{[\s\S]*?\n\}/)
  assert.ok(fnMatch, 'expected computeDetailSignature in src/ui.js')
  const related = page.match(/function relatedAlbums \(t\) \{[\s\S]*?\n\}/)
  assert.ok(related, 'expected relatedAlbums in src/ui.js')
  const held = page.match(/const heldBytes = [^\n]+/)
  assert.ok(held, 'expected heldBytes in src/ui.js')

  const runSig = (tile, tab = 'album') => {
    const fn = new Function(
      'tab',
      'placeArg',
      'S',
      'needsToken',
      'infoShown',
      'libraryTiles',
      'fold',
      'artistAll',
      'watchStore',
      'watchId',
      'detailSeason',
      'blurSpoilers',
      'history',
      'savedMusicView',
      `${held[0]}\n${related[0]}\n${fnMatch[0]}\nreturn computeDetailSignature()`
    )
    return fn(
      tab,
      tab === 'artist' ? tile.artist : tile.key,
      { loaded: true, status: { privateRouting: false }, cast: false, chromecast: false },
      false,
      new Set(),
      () => [tile],
      (s) => String(s || '').toLowerCase(),
      false,
      {},
      (e) => e.id,
      null,
      false,
      { state: null },
      () => false
    )
  }

  const flacEntry = {
    key: 'k-flac-1',
    id: 'mb:rel1:s01e01',
    title: 'Test Band · First Light',
    size: 1000,
    local: true
  }
  const ytEntry = {
    key: 'k-yt-1',
    id: 'yt:tbDawn00001:s01e01',
    title: 'Test Band · First Light',
    size: 300,
    local: true
  }
  const merged = {
    key: 'mb:rel1',
    kind: 'album',
    title: 'Test Band · First Light',
    album: 'First Light',
    artist: 'Test Band',
    saved: 1,
    partial: false,
    releases: 1,
    keys: [flacEntry.key, ytEntry.key],
    items: [{ e: flacEntry, season: 1, episode: 1, copies: 2, alts: [ytEntry] }]
  }
  const flacOnly = {
    ...merged,
    keys: [flacEntry.key],
    items: [{ e: flacEntry, season: 1, episode: 1, copies: 1, alts: [] }]
  }

  assert.notEqual(
    runSig(merged),
    runSig(flacOnly),
    'removing a folded YouTube copy must invalidate the detail render signature'
  )
  assert.notEqual(
    runSig(merged, 'artist'),
    runSig(flacOnly, 'artist'),
    'removing a folded copy must invalidate the artist playback choices'
  )
})
