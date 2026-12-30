import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { page } from '../src/ui.js'

const between = (from, to) => {
  const start = page.indexOf(from)
  const end = page.indexOf(to, start)
  assert.ok(start > 0 && end > start, `expected ${from} in src/ui.js`)
  return page.slice(start, end)
}
const fn = (name) => between(`function ${name} (`, '\n}\n') + '\n}\n'
const asyncFn = (name) => 'async ' + fn(name)
const line = (name) => between(`const ${name} = `, '\n') + '\n'

// The album page's own code for reading track details and painting them, over just enough of a page to hold rows.
// `work.reads` counts each time a row is asked which track it shows.
function albumPage() {
  const work = { reads: 0 }
  const frames = []
  const body = { nodes: [] }
  body.querySelectorAll = (sel) => body.nodes.filter((n) => n.sel === sel)
  body.querySelector = (sel) => body.querySelectorAll(sel)[0] || null
  const node = (sel, name, key) => ({
    sel,
    textContent: '',
    title: '',
    attrs: {},
    get isConnected() {
      return body.nodes.includes(this)
    },
    get dataset() {
      if (sel !== '[data-am]') work.reads++
      return { [name]: key }
    },
    setAttribute(k, v) {
      this.attrs[k] = v
    },
    replaceChildren() {}
  })
  const tiles = []
  const ctx = vm.createContext({
    $: () => body,
    api: async () => ({
      media: {
        container: 'flac',
        duration: 200,
        audio: [{ codec: 'FLAC', depth: 16, rate: 44100 }]
      }
    }),
    libraryTiles: () => tiles,
    requestAnimationFrame: (f) => frames.push(f),
    queueLengthReady: () => {},
    albumFacts: () => 'facts',
    albumQuietLine: () => [],
    YT_LABEL: 'YouTube',
    SC_LABEL: 'SoundCloud'
  })
  vm.runInContext(
    'const infoData = new Map(), infoBusy = new Set(), infoPending = new Map(), infoEntries = new Map()\n' +
      [
        'isYt',
        'isSc',
        'saved',
        'where',
        'copyQuality',
        'trackName',
        'trackSecs',
        'trackMixed',
        'musicText'
      ]
        .map(line)
        .join('') +
      [
        'duration',
        'bitrate',
        'shortQuality',
        'qualityOf',
        'trackMeta',
        'commonQuality',
        'trackDeleteLabel'
      ]
        .map(fn)
        .join('') +
      asyncFn('readInfo') +
      between('// Headers land one by one', '// ---- Music: one queue'),
    ctx
  )
  return {
    work,
    tiles,
    show(t) {
      body.nodes = [node('[data-am]', 'am', t.key)]
      for (const i of t.items) {
        for (const name of ['q', 'dur', 'del'])
          body.nodes.push(node(`[data-${name}]`, name, i.e.key))
      }
    },
    answer: (key) => ctx.readInfo(key),
    frame() {
      for (const f of frames.splice(0)) f()
    },
    rows: (name) => body.querySelectorAll(`[data-${name}]`)
  }
}
const song = (n, more = {}) => ({
  e: { key: 'k' + n, id: 'mb:a:s01e' + n, size: 3e7, local: true, music: { title: 'Song ' + n } },
  alts: [],
  copies: 1,
  ...more
})
const album = (key, items) => ({ key, artist: 'Band', items })
const N = 40

test('details that land together repaint an album page once, reading each row once', async () => {
  const p = albumPage()
  const t = album(
    'a',
    Array.from({ length: N }, (_, n) => song(n))
  )
  p.tiles.push(t)
  p.show(t)
  // No frame runs in a hidden tab, so this is also a tab that was hidden while every answer landed.
  await Promise.all(t.items.map((i) => p.answer(i.e.key)))
  p.frame()
  assert.ok(p.work.reads <= 3 * N, `${p.work.reads} row reads for ${N} tracks`)
  assert.deepEqual(new Set(p.rows('dur').map((c) => c.textContent)), new Set(['3:20']))
  assert.ok(p.rows('q').every((l) => l.title.startsWith('FLAC · 16-bit 44.1 kHz')))
})

test('details that land one by one read each row once per answer', async () => {
  const p = albumPage()
  const t = album(
    'a',
    Array.from({ length: N }, (_, n) => song(n))
  )
  p.tiles.push(t)
  p.show(t)
  for (const [n, i] of t.items.entries()) {
    await p.answer(i.e.key)
    p.frame()
    assert.equal(p.rows('dur')[n].textContent, '3:20', 'each length shows with its own answer')
  }
  assert.ok(p.work.reads <= 3 * N * N, `${p.work.reads} row reads for ${N} answers`)
})

test('a repaint keeps delete labels, YouTube copies and rows that share a key right', async () => {
  const p = albumPage()
  const t = album('a', [
    song(1),
    song(2, { alts: [{ id: 'yt:x', key: 'y' }], copies: 2 }),
    song(3),
    song(3, { copies: 3 })
  ])
  p.tiles.push(t)
  p.show(t)
  for (const key of ['k1', 'k2', 'k3']) await p.answer(key)
  p.frame()
  assert.deepEqual(
    p.rows('q').map((l) => l.textContent),
    ['', 'Also from YouTube', '3 copies', '3 copies']
  )
  assert.deepEqual(
    p.rows('del').map((b) => [b.title, b.attrs['aria-label']]),
    [
      ['Delete', 'Delete Song 1'],
      ['Delete FLAC copy', 'Delete FLAC copy of Song 2'],
      ['Delete', 'Delete Song 3'],
      ['Delete', 'Delete Song 3']
    ]
  )
})

test('a repaint owed to one album never lands on the next, and the next still gets its own', async () => {
  const p = albumPage()
  const a = album('a', [song(1)])
  const b = album('b', [song(1, { copies: 2 }), song(2)])
  p.tiles.push(a, b)
  p.show(a)
  await p.answer('k1')
  p.show(b)
  p.frame()
  assert.deepEqual(
    p.rows('dur').map((c) => c.textContent),
    ['', '']
  )
  await p.answer('k2')
  p.frame()
  assert.deepEqual(
    p.rows('dur').map((c) => c.textContent),
    ['3:20', '3:20']
  )
  await p.answer('k2')
  p.show({ key: 'gone', items: [] })
  p.frame()
})
