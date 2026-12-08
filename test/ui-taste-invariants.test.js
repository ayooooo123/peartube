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
