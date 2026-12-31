// Discover on the relay page follows the vault: a lock takes the followed creators off the page, an unlock brings them
// back without a reload, and no answer from before a lock is painted after it. Runs the page's own code over a small
// fake page and a fake relay. Creators are synthetic.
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
const tick = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}

// A virtual clock for the event stream tests: timers and answers run in order, without real waiting.
function virtualClock() {
  const timers = new Map()
  let id = 0
  const clock = {
    now: 0,
    set(run, ms = 0, every = 0) {
      timers.set(++id, { at: clock.now + ms, run, every })
      return id
    },
    clear: (timer) => timers.delete(timer),
    async until(end) {
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        const [key, timer] = due
        clock.now = timer.at
        if (timer.every) timer.at += timer.every
        else timers.delete(key)
        timer.run()
        await tick()
      }
      clock.now = end
    }
  }
  return clock
}

class Node {
  constructor(attrs = {}, kids = []) {
    this.dataset = {}
    this.attrs = attrs
    this.value = ''
    this.hidden = false
    this.classes = new Set()
    this.classList = {
      toggle: (name, on) => (on ? this.classes.add(name) : this.classes.delete(name)),
      add: (name) => this.classes.add(name),
      remove: (name) => this.classes.delete(name),
      contains: (name) => this.classes.has(name)
    }
    this.drawn = []
    this.replaceChildren(...kids)
    this.isConnected = true
  }
  replaceChildren(...kids) {
    for (const old of this.kids || []) if (old instanceof Node) old.leave()
    this.kids = kids.flat(9).filter((k) => k !== null && k !== undefined && k !== false)
    this.drawn.push(this.textContent.trim())
  }
  leave() {
    this.isConnected = false
    for (const kid of this.kids) if (kid instanceof Node) kid.leave()
  }
  prepend(kid) {
    this.kids.unshift(kid)
  }
  set textContent(text) {
    this.kids = text ? [text] : []
  }
  get textContent() {
    return this.kids.map((k) => (k instanceof Node ? k.textContent : String(k))).join(' ')
  }
  all() {
    return this.kids.flatMap((k) => (k instanceof Node ? [k, ...k.all()] : []))
  }
  querySelectorAll() {
    return this.all().filter((n) => n.dataset.dthumb)
  }
  querySelector() {
    return this.all().find((n) => n.attrs.src) || null
  }
  addEventListener() {}
  setAttribute() {}
  focus() {}
  scrollIntoView() {
    this.scrolledTo = true
  }
}

const creator = (n) => ({
  id: 'youtube:c' + n,
  source: 'youtube',
  name: 'Secret Creator ' + n,
  url: 'https://www.youtube.com/channel/c' + n,
  avatar: '/v1/discover/thumb/avatar' + n
})
const item = (n) => ({
  id: 'i' + n,
  source: 'youtube',
  creatorId: 'youtube:c' + n,
  creatorName: 'Secret Creator ' + n,
  title: 'Secret Film ' + n,
  url: 'https://www.youtube.com/watch?v=' + n,
  thumbnail: '/v1/discover/thumb/film' + n
})
const ANSWER_MS = 300
const FEED = '/v1/discover/feed'
const CREATORS = '/v1/discover/creators'
const STATUS = '/v1/vault/status'

// seals: the relay hides the follow list while its vault is locked, as the apps do. A relay without that rule goes
// on answering with the names, and the page has to hide them all the same.
// io: pictures are asked for when the page's IntersectionObserver says that their box is near, as in a browser.
function open({
  vault = true,
  owner = true,
  seals = true,
  follows = [1, 2],
  clock = null,
  io = false
} = {}) {
  const relay = {
    locked: false,
    follows: follows.map(creator),
    asked: [],
    tokens: [], // of each vault read
    held: [],
    hold: null
  }
  const status = () => ({ configured: vault, locked: vault && relay.locked, slots: [] })
  const hidden = () => seals && relay.locked
  const answer = (path, method, body) => {
    // The relay keeps Discover and the vault for its owner.
    if (!owner) return [403, { error: 'only the owner' }]
    if (path === '/v1/discover/watch') {
      return [200, { streamUrl: '/s', title: 'Secret Film', creator: { name: 'Secret Creator 1' } }]
    }
    if (path === '/v1/discover/browse') {
      const rows = [
        ...relay.follows.map((c) => ({ ...c, followed: true })),
        { ...creator(7), followed: false }
      ]
      return [200, { creators: rows, items: [item(1)], errors: [] }]
    }
    if (path.startsWith(CREATORS + '/') && method === 'DELETE') {
      relay.follows = relay.follows.filter((c) => !path.endsWith(encodeURIComponent(c.id)))
      return [200, { creators: relay.follows }]
    }
    if (path === STATUS) return [200, status()]
    if (path === '/v1/vault/lock') {
      relay.locked = true
      return [200, status()]
    }
    if (path === '/v1/vault/unlock') {
      relay.locked = false
      return [200, { status: status() }]
    }
    if (path === CREATORS && method === 'POST') {
      if (hidden() || relay.full) return [503, { error: 'Failed to persist followed creators' }]
      relay.follows = [...relay.follows, creator(body.url)]
      return [200, { creator: creator(body.url), creators: relay.follows }]
    }
    if (path === CREATORS) return [200, { creators: hidden() ? [] : relay.follows }]
    if (path.startsWith(FEED)) {
      const seen = hidden() ? [] : relay.follows
      const errors = seen.length ? [{ name: 'Secret Creator 9', message: 'no answer' }] : []
      const items = seen.map((c) => item(c.id.at(-1)))
      return [200, { creators: seen, items, errors: relay.noErrors ? [] : errors }]
    }
    if (path.startsWith('/v1/discover/thumb/')) return [hidden() ? 404 : 200, {}]
    return [200, {}]
  }
  // An ended request rejects at once, as in a browser: what the relay says later reaches nobody.
  const orEnded = (signal, wait) =>
    Promise.race([
      wait,
      new Promise((resolve, reject) =>
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      )
    ])
  // The answer in three parts, relay.trickle ms apart.
  const parts = (signal, text, stuck) => {
    const bytes = new TextEncoder().encode(text)
    const third = Math.ceil(bytes.length / 3)
    let at = 0
    return {
      getReader: () => ({
        read: async () => {
          if (stuck) await orEnded(signal, new Promise(() => {}))
          if (at >= bytes.length) return { done: true }
          if (relay.trickle) {
            await orEnded(signal, new Promise((resolve) => clock.set(resolve, relay.trickle)))
          }
          return { done: false, value: bytes.slice(at, (at += third)) }
        }
      })
    }
  }
  const fetch = async (url, { method = 'GET', body, signal, headers } = {}) => {
    const path = url.split('?')[0]
    if (path === STATUS) relay.tokens.push(headers.authorization || '')
    relay.asked.push(method === 'GET' ? path : method + ' ' + path)
    if (path === STATUS)
      relay.reading = Math.max(relay.reading || 0, (relay.open = (relay.open || 0) + 1))
    // true fails with 500, a number with that status.
    const fails = relay.fails?.(path)
    const [code, data] = fails
      ? [fails === true ? 500 : fails, { error: 'made-up failure' }]
      : relay.empty?.(path)
        ? [200, { creators: path === CREATORS ? [] : relay.follows, items: [], errors: [] }]
        : answer(path, method, body ? JSON.parse(body) : null)
    try {
      if (clock) await orEnded(signal, new Promise((resolve) => clock.set(resolve, ANSWER_MS)))
      if (relay.hold?.(path, method)) {
        await orEnded(signal, new Promise((resolve) => relay.held.push(resolve)))
      }
    } finally {
      if (path === STATUS) relay.open--
    }
    const text = relay.raw?.(path) ?? JSON.stringify(data)
    return {
      status: code,
      ok: code < 400,
      body: parts(signal, text, relay.stuck?.(path)),
      json: async () => JSON.parse(text),
      blob: async () => path
    }
  }
  const nodes = new Map()
  const $ = (id) => {
    if (!nodes.has(id)) nodes.set(id, new Node())
    return nodes.get(id)
  }
  const everything = () => [...nodes.values()].flatMap((n) => [n, ...n.all()])
  const listeners = {}
  // Every picture address that was made and not given back.
  const blobs = new Set()
  const observers = []
  class IntersectionObserver {
    constructor(seen) {
      this.seen = seen
      this.boxes = new Set()
      observers.push(this)
    }
    observe(box) {
      this.boxes.add(box)
    }
    unobserve(box) {
      this.boxes.delete(box)
    }
  }
  const ctx = vm.createContext({
    $,
    h: (tag, attrs, ...kids) => new Node(attrs || {}, kids),
    fetch,
    AbortController,
    TextDecoder,
    URLSearchParams,
    URL: {
      createObjectURL: (path) => {
        const url = 'blob:' + path + '#' + relay.asked.length
        blobs.add(url)
        return url
      },
      revokeObjectURL: (url) => blobs.delete(url)
    },
    document: {
      visibilityState: 'visible',
      addEventListener: (name, listener) => (listeners[name] = listener),
      querySelectorAll: (sel) =>
        sel === '[data-dthumb]' ? everything().filter((n) => n.dataset.dthumb) : [],
      body: new Node()
    },
    history: { state: {}, replaceState: () => {} },
    localStorage: { setItem: () => {} },
    clearInterval: () => {},
    setInterval: (run, ms) => {
      listeners.poll = run
      clock?.set(run, ms, ms)
    },
    setTimeout: clock ? clock.set : () => 0,
    clearTimeout: clock ? clock.clear : () => {},
    Date: class extends Date {
      static now() {
        return clock ? clock.now : super.now()
      }
    }
  })
  // `window` of the page. Without an IntersectionObserver every picture is asked for at once.
  if (io) ctx.IntersectionObserver = IntersectionObserver
  ctx.window = ctx
  // soon() stands beside refresh() and comes with it, or on a line of its own.
  const pacedSoon = page.includes('\nfunction soon (')
  vm.runInContext(
    `const S = { settings: ${owner ? '{}' : 'null'}, vault: null, entries: [], jobs: [], status: {} }
    let token = '', needsToken = false, tab = 'discover', pressing = false, refreshQueued = false, blocked = false
    let videoQueue = []
    const events = {}
    let extCfg = null, extCfgLoaded = false
    const playerBlocking = () => blocked
    let player = null, opened = [], places = [], videoQueueIdx = 0, videoQueueShuffle = false, videoQueueLabel = ''
    const openPlayer = entry => opened.push(entry.title), primeAudioGesture = () => {}, showStatus = () => {}
    const clearVideoQueue = () => {}, rememberEntrySource = () => {}
    const goPlace = (place, then) => { places.push(place); then() }
    const noop = () => {}
    const noticeJobs = noop, restoreMusic = noop, paintBoot = noop, pollMirrors = noop, srcActive = noop
    const askGlobal = async () => {}
    const plugin = () => ({})
    const render = () => { if (tab === 'discover') renderDiscover() }
    const recordNetSample = noop
    ${pacedSoon ? '' : 'let refreshTimer = null'}
    ${pacedSoon ? '' : clock ? between('const soon = ', '\n') : 'let soon = null'}
    const redrawKeepingFocus = (box, kids) => box.replaceChildren(...kids)
    const visitedShelves = () => [], libraryTiles = () => [], artistList = () => []
    const sourceLabel = name => name, duration = String
    let cameFrom = '', nextTab = 'discover', placeArg = '', savedListenDetail = false, watchSaved = false
    let infoTimer = 0, afterPlace = null, detailRenderSig = '', detailPlaceKey = ''
    const readPlace = () => ({ name: nextTab, arg: '' }), savedMusicView = () => false, enterPlace = () => 0
    const DETAIL_ROOM = {}, PAGE_ROOM = {}, ROOMS = [], PLACES = {}
    const infoShown = new Map(), infoWatched = new Map()
    const showFindWords = noop, stopSimilarPage = noop, paintBar = noop, scrollBack = noop
    $('authForm').hidden = true
    const loadExternalConfig = noop, renderSettings = noop
    ` +
      fn('authHeaders') +
      fn('signInFirst') +
      between('async function api (', '// The button is off') +
      between('async function act (', 'function copyText') +
      fn('showTab') +
      // From below the line of playerBlocking, which has its stand-in above.
      between('const playerBlocking = ', 'let settingsLoaded').replace(/^.*\n/, '') +
      between('const hueOf = ', "$('discAsk').onclick") +
      between("$('vaultUnlockPassBtn').onclick", "$('pairStartBtn').onclick") +
      between("$('authForm').onsubmit", 'showTab()\npaintBoot()') +
      between('events.onmessage = ', 'setInterval(() => { if (tvsOpen()') +
      // Without a clock no timer fires: an event refreshes at once.
      (clock ? '' : '\nsoon = () => refresh()'),
    ctx
  )
  const run = (code) => vm.runInContext(code, ctx)
  return {
    relay,
    run,
    text: (id) => $(id).textContent,
    node: $,
    blobs,
    // The observer reports these boxes as near, also when they have left the page since.
    boxes: () => observers.flatMap((o) => [...o.boxes]),
    near: (boxes) => {
      for (const o of observers) o.seen(boxes.map((target) => ({ target, isIntersecting: true })))
    },
    press(id, label) {
      const button = $(id)
        .all()
        .find((n) => n.attrs.onclick && n.textContent === label)
      assert.ok(button, `the page has a "${label}" button`)
      return button.attrs.onclick({ currentTarget: null, stopPropagation() {} })
    },
    // A page without this part fails the test here, by assertion.
    has: (name) => assert.notEqual(run(`typeof ${name}`), 'undefined', `the page has ${name}`),
    comeBack: () => listeners.visibilitychange?.(),
    poll: () => listeners.poll(),
    async go(place) {
      run(`nextTab = '${place}'; showTab()`)
      await tick()
    },
    count: (path) => relay.asked.filter((p) => p === path).length,
    // Everything a person could still read or see of the follow list, in the open place or a hidden one.
    secrets() {
      return everything()
        .flatMap((n) => [n.attrs.src, n.attrs.title, n.attrs['aria-label'], ...n.kids])
        .filter((s) => typeof s === 'string' && /Secret|blob:/.test(s))
    },
    async start() {
      run('render()')
      await tick()
      run('refresh()')
      await tick()
    },
    async lock() {
      run("$('vaultLockBtn').onclick({ currentTarget: null })")
      await tick()
    },
    async unlock() {
      $('vaultPassInput').value = 'synthetic'
      run("$('vaultUnlockPassBtn').onclick({ currentTarget: null })")
      await tick()
    },
    event() {
      run('events.onmessage({ data: \'{"event":"update"}\' })')
    },
    follow: (name) => run(`followDiscoverCreator({ url: '${name}' }, null, 'discFollowMsg')`),
    async release() {
      relay.hold = null
      for (const go of relay.held.splice(0)) go()
      await tick()
    }
  }
}
const assertShown = (p, message) => {
  assert.match(p.text('discCreators'), /Secret Creator 1.*Secret Creator 2/, message)
  assert.match(p.text('discFeedGrid'), /Secret Film 1.*Secret Film 2/, message)
}
const assertLocked = (p, message) => {
  assert.deepEqual(p.secrets(), [], message)
  assert.match(p.text('discFeedGrid'), /vault is locked.*Unlock/, message)
}

for (const seals of [true, false]) {
  const kind = seals ? 'a relay that seals the follows' : 'a relay that still answers with names'

  test(`a lock takes names, films, errors and pictures off the page: ${kind}`, async () => {
    const p = open({ seals })
    await p.start()
    assertShown(p, 'before the lock')
    assert.match(p.text('discErrors'), /Secret Creator 9/)
    assert.ok(p.secrets().some((s) => s.startsWith('blob:')))
    await p.lock()
    assertLocked(p)
    p.run('render()')
    await tick()
    assertLocked(p, 'a redraw keeps the page locked')
  })

  test(`an unlock loads creators and feed once, without a reload: ${kind}`, async () => {
    const p = open({ seals })
    await p.start()
    await p.lock()
    assertLocked(p)
    p.relay.asked = []
    await p.unlock()
    p.event()
    await tick()
    assertShown(p, 'after the unlock')
    assert.ok(p.secrets().some((s) => s.startsWith('blob:/v1/discover/thumb/film1#')))
    for (const s of p.secrets()) if (s.startsWith('blob:')) assert.ok(p.blobs.has(s), s)
    assert.deepEqual([p.count(CREATORS), p.count(FEED)], [1, 1])
  })

  test(`a page opened while the vault is locked says so, and fills on unlock: ${kind}`, async () => {
    const p = open({ seals })
    p.relay.locked = true
    await p.start()
    assertLocked(p)
    await p.unlock()
    assertShown(p)
  })

  for (const [what, held] of [
    ['creators', (path, method) => path === CREATORS && method === 'GET'],
    ['feed', (path) => path === FEED],
    ['picture', (path) => path.startsWith('/v1/discover/thumb/')]
  ]) {
    test(`a ${what} answer that arrives after the lock paints nothing: ${kind}`, async () => {
      const p = open({ seals })
      p.relay.hold = held
      await p.start()
      assert.ok(p.relay.held.length, 'the answer is on its way')
      await p.lock()
      await p.release()
      assertLocked(p)
      await p.unlock()
      assertShown(p, 'and it does not stop the next load')
    })
  }

  test(`a follow that was accepted before the lock paints nothing after it: ${kind}`, async () => {
    const p = open({ seals })
    await p.start()
    p.relay.hold = (path, method) => method === 'POST' && path === CREATORS
    const followed = p.follow('3')
    await tick()
    await p.lock()
    await p.release()
    await followed
    assertLocked(p)
    assert.equal(p.text('discFollowMsg'), '')
    await p.unlock()
    assert.match(p.text('discCreators'), /Secret Creator 3/)
  })

  test(`a quick lock and unlock during a feed request ends with the names: ${kind}`, async () => {
    const p = open({ seals })
    p.relay.hold = (path) => path === FEED
    await p.start()
    p.relay.noErrors = true
    const locked = p.lock()
    const unlocked = p.unlock()
    await Promise.all([locked, unlocked])
    await p.release()
    assertShown(p)
    assert.equal(p.text('discErrors'), '', 'the answer asked before the lock was dropped')
    p.relay.asked = []
    p.event()
    await tick()
    assert.deepEqual([p.count(CREATORS), p.count(FEED)], [0, 0], 'settled')
  })
}

test('a lock in another tab counts at once, also behind the player and in another place', async () => {
  const p = open()
  await p.start()
  p.run("tab = 'watch'; blocked = true")
  p.relay.locked = true
  p.event()
  await tick()
  assertLocked(p)
})

for (const [when, look] of [
  [
    'by the poll, behind the player',
    (p) => {
      p.run('blocked = true')
      p.poll()
    }
  ],
  [
    'by the poll, in a hidden tab with an open player',
    (p) => {
      p.run("blocked = true; document.visibilityState = 'hidden'")
      p.poll()
    }
  ],
  ['when a hidden tab comes back', (p) => p.comeBack()]
]) {
  test(`a lock that sent the page no event is found ${when}`, async () => {
    const p = open()
    await p.start()
    p.relay.locked = true
    look(p)
    await tick()
    assertLocked(p)
  })
}

test('a vault state asked for before the lock cannot undo it', async () => {
  const p = open()
  await p.start()
  p.relay.hold = (path) => path === STATUS
  p.run('refresh()')
  await tick()
  p.relay.hold = null
  await p.lock()
  p.relay.asked = []
  await p.release()
  assertLocked(p)
  assert.equal(p.count(CREATORS), 0)
})

for (const path of [CREATORS, FEED]) {
  test(`a lock the page never saw does not leave ${path} empty`, async () => {
    const p = open()
    p.relay.noErrors = true
    await p.start()
    // Locked and unlocked again by another program while this page asks: it gets the empty answer of a locked relay.
    p.relay.hold = (asked) => asked === path
    p.relay.locked = true
    p.run(
      path === FEED ? 'loadDiscoverFeed(true)' : 'discState.loaded = false; loadDiscoverInitial()'
    )
    p.relay.locked = false
    p.event()
    await tick()
    await p.release()
    assertShown(p)
  })
}

// Five relay events a second for 30 s, each answer 300 ms late: a job at work on the relay.
const STREAM_MS = 30_000
const EVENT_MS = 200
// One read of the vault per second of pause plus the answer (24 in 30 s), and one per 4-second poll (7).
const VAULT_LIMIT = 31
// An event can come just after a read began: the rest of that read, the pause of one second, and the next answer.
const SEEN_LIMIT_MS = ANSWER_MS + 1000 + ANSWER_MS
async function stream(t, opts, during = async () => {}) {
  const clock = virtualClock()
  const p = open({ ...opts, clock })
  Object.assign(p.relay, opts.relay)
  p.run('render(); refresh()')
  const events = clock.set(() => p.event(), EVENT_MS, EVENT_MS)
  await during(p, clock)
  await clock.until(STREAM_MS)
  t.diagnostic(`creators ${p.count(CREATORS)}, feed ${p.count(FEED)}, vault ${p.count(STATUS)}`)
  clock.clear(events)
  return p
}
const atMost = (p, creators, feed, vault = VAULT_LIMIT) => {
  const asked = [p.count(CREATORS), p.count(FEED), p.count(STATUS)]
  assert.ok(
    asked[0] <= creators && asked[1] <= feed && asked[2] <= vault,
    `asked ${asked} (creators, feed, vault), at most ${[creators, feed, vault]}`
  )
  assert.doesNotMatch(p.text('discFeedGrid'), /Loading/)
}

test('event stream, no follows: an empty list is asked for again once at most', async (t) => {
  atMost(await stream(t, { follows: [] }), 2, 0)
})

test('event stream, follows with an empty feed: both are asked for again once at most', async (t) => {
  const p = await stream(t, {
    relay: { empty: (path) => path === FEED }
  })
  atMost(p, 2, 2)
})

test('event stream, follows with films: nothing is asked for again', async (t) => {
  const p = await stream(t, {})
  atMost(p, 1, 1)
  assertShown(p)
})

test('event stream, a lock and an unlock in the middle: each is seen in time, then one load', async (t) => {
  let slowest = 0
  const turned = async (p, clock, locked, at) => {
    await clock.until(at)
    p.relay.locked = locked
    const seen = () => /vault is locked/.test(p.text('discFeedGrid')) === locked
    while (!seen() && clock.now < at + 5000) {
      await clock.until(clock.now + 10)
    }
    slowest = Math.max(slowest, clock.now - at)
  }
  // Every 50 ms of a whole pause and answer, so that the lock falls into each part of it.
  for (let shift = 0; shift < 1400; shift += 50) {
    const p = await stream({ diagnostic() {} }, {}, async (p, clock) => {
      await turned(p, clock, true, 9_000 + shift)
      assertLocked(p)
      await turned(p, clock, false, 18_000 + shift)
    })
    atMost(p, 2, 2)
    assertShown(p)
  }
  t.diagnostic(`longest time until a turn is seen: ${slowest} ms`)
  assert.ok(slowest <= SEEN_LIMIT_MS + EVENT_MS, `${slowest} ms`)
})

test('one event in the pause after a read is not lost', async () => {
  const clock = virtualClock()
  const p = open({ clock })
  p.run('render(); refresh()')
  await clock.until(8_600)
  p.event()
  await clock.until(9_000)
  p.relay.locked = true
  p.event()
  // Before the next 4-second poll, at 12 s.
  await clock.until(9_000 + SEEN_LIMIT_MS)
  assertLocked(p)
})

test('event stream, an unlock whose first answer is empty: the names come with the second', async (t) => {
  const p = await stream(t, {}, async (p, clock) => {
    await clock.until(9_000)
    p.relay.locked = true
    await clock.until(15_000)
    let first = true
    p.relay.empty = (path) => path === CREATORS && first && !(first = false)
    p.relay.locked = false
  })
  atMost(p, 3, 2)
  assertShown(p)
})

test('event stream, an unlock always answered empty: once more per unlock, then the page rests', async (t) => {
  const p = await stream(t, { follows: [] }, async (p, clock) => {
    await clock.until(9_000)
    p.relay.locked = true
    await clock.until(15_000)
    p.relay.locked = false
  })
  atMost(p, 4, 0)
})

for (const [what, path] of [
  ['creators', CREATORS],
  ['vault', STATUS]
]) {
  test(`event stream, failed ${what} requests: no storm, and the page recovers`, async (t) => {
    const p = await stream(t, {}, async (p, clock) => {
      await clock.until(5_000)
      p.relay.fails = (asked) => asked === path
      p.relay.locked = true
      await clock.until(8_000)
      p.relay.locked = false
      await clock.until(20_000)
      p.relay.fails = null
    })
    // A failed list is asked for again at each redraw of the 4-second poll, as before.
    atMost(p, 9, 2)
    assertShown(p)
  })
}

test('a follow refused while an older read of the vault is on its way says why', async () => {
  const p = open()
  await p.start()
  p.relay.hold = (path) => path === STATUS
  p.event()
  p.relay.hold = null
  p.relay.locked = true
  const followed = p.follow('3')
  await tick()
  await p.release()
  await followed
  assert.match(p.text('discFollowMsg'), /vault is locked/)
  assertLocked(p)
})

test('a follow refused while the vault is locked says why', async () => {
  const p = open()
  await p.start()
  // The page has not heard of this lock yet: the refusal is the first word of it.
  p.relay.locked = true
  await p.follow('3')
  await tick()
  assert.match(p.text('discFollowMsg'), /vault is locked/)
  assertLocked(p)
  await p.follow('3')
  assert.match(p.text('discFollowMsg'), /vault is locked/)
})

test('a follow refused for another reason shows the reason of the relay', async () => {
  const p = open()
  await p.start()
  p.relay.full = true
  await p.follow('3')
  assert.equal(p.text('discFollowMsg'), 'Failed to persist followed creators')
  assertShown(p)
})

// ---- Before the first word on the vault.
for (const locked of [true, false]) {
  test(`no names before the first vault answer, ${locked ? 'locked' : 'unlocked'}`, async () => {
    const p = open({ seals: false })
    p.relay.locked = locked
    p.relay.hold = (path) => path === STATUS
    p.run('render()')
    await tick()
    assert.deepEqual([p.count(STATUS), p.count(CREATORS)], [1, 1], 'both are asked for at once')
    assert.deepEqual(p.secrets(), [])
    await p.release()
    if (locked) assertLocked(p)
    else assertShown(p)
    assert.deepEqual([p.count(STATUS), p.count(CREATORS)], [1, 1])
  })
}

test('while the vault cannot be read, a neutral text and no names; the poll asks again', async () => {
  const clock = virtualClock()
  const p = open({ clock, seals: false })
  p.relay.fails = (path) => path === STATUS
  p.run('render(); refresh()')
  for (let at = 1_000; at <= 11_000; at += 1_000) {
    await clock.until(at)
    assert.deepEqual(p.secrets(), [], `at ${at} ms`)
  }
  assert.match(p.text('discFeedGrid'), /if the vault is locked/)
  assert.ok(p.count(STATUS) >= 3 && p.count(STATUS) <= 6, `asked ${p.count(STATUS)} times`)
  p.relay.fails = null
  await clock.until(18_000)
  assertShown(p)
})

// ---- A vault read that hears nothing for two minutes ends, so the ones after it can run.
const SILENCE_MS = 120_000

test('a silent vault read ends: the page keeps what it knew, the next refresh asks again, a late answer is ignored', async () => {
  const clock = virtualClock()
  const p = open({ clock })
  p.run('render(); refresh()')
  await clock.until(5_000)
  assertShown(p)
  p.relay.hold = (path) => path === STATUS
  p.relay.asked = []
  await clock.until(SILENCE_MS)
  assert.equal(p.count(STATUS), 1, 'the others wait for the silent read')
  // The silent one began with the check at 8 s and ended at 128 s; the check at 132 s starts the next.
  await clock.until(SILENCE_MS + 13_000)
  assertShown(p, 'a known state stays')
  assert.equal(p.relay.reading, 1)
  assert.equal(p.count(STATUS), 2, 'the next one has started')

  // The second one is silent too; the vault locks, and the third is answered.
  p.relay.locked = true
  p.relay.hold = null
  await clock.until(2 * SILENCE_MS + 20_000)
  assertLocked(p)
  // Both silent ones answer now, with the unlocked vault of back then.
  p.relay.asked = []
  for (const late of p.relay.held.splice(0)) late()
  await tick()
  assertLocked(p)
  assert.deepEqual([p.count(CREATORS), p.count(FEED)], [0, 0])
})

test('a silent read of an unknown vault: no names before or after its end, nor from its late answer', async () => {
  const clock = virtualClock()
  const p = open({ clock, seals: false })
  p.relay.hold = (path) => path === STATUS
  p.run('render(); refresh()')
  for (let at = 10_000; at <= SILENCE_MS + 10_000; at += 10_000) {
    await clock.until(at)
    assert.deepEqual(p.secrets(), [], `at ${at} ms`)
  }
  assert.match(p.text('discFeedGrid'), /if the vault is locked/)
  assert.equal(p.count(STATUS), 2, 'asked again after the end')
  p.relay.held.shift()()
  await tick()
  assert.deepEqual(p.secrets(), [], 'the late answer')
  p.relay.hold = null
  await p.release()
  await clock.until(SILENCE_MS + 12_000)
  assertShown(p)
})

for (const [what, ms, shown] of [
  ['is slow but never silent goes on', SILENCE_MS - 20_000, true],
  ['stops in the middle ends too', SILENCE_MS + 20_000, false]
]) {
  test(`a vault answer that ${what}`, async () => {
    const clock = virtualClock()
    const p = open({ clock })
    p.relay.trickle = ms
    // Only the vault is slow: the list was read before.
    p.has('readVault')
    p.run("discState.loaded = true; tab = 'watch'; readVault()")
    await clock.until(3 * ms + 1_000)
    assert.equal(p.run('Boolean(S.vault)'), shown)
    assert.equal(p.count(STATUS) > 1, !shown)
    if (!shown) {
      await p.go('discover')
      assert.match(p.text('discFeedGrid'), /if the vault is locked/)
    }
  })
}

test('a relay that has no vault route keeps its films on the page when a later read fails', async () => {
  const p = open()
  p.relay.fails = (path) => path === STATUS && 404
  await p.start()
  assertShown(p)
  p.relay.fails = (path) => path === STATUS
  p.has('readVault')
  await p.run('readVault()')
  p.run('render()')
  assertShown(p)
})

test('a follow before the first vault answer paints nothing while the vault cannot be read', async () => {
  const p = open()
  p.relay.fails = (path) => path === STATUS
  await p.start()
  await p.follow('3')
  assert.deepEqual(p.secrets(), [])
  assert.equal(p.count('POST ' + CREATORS), 0)
})

test('a relay without a vault: the films wait for one vault answer beside the list, no longer', async () => {
  const clock = virtualClock()
  const p = open({ clock, vault: false })
  p.run('render(); refresh()')
  await clock.until(2 * ANSWER_MS)
  assertShown(p, 'the list and the vault in one round trip, then the feed')
})

// ---- A lock clears everything that names a followed creator.
test('a lock clears the toast, also a dismissed one, and the entered handle', async () => {
  for (const dismissed of [false, true]) {
    const p = open()
    await p.start()
    p.press('discCreators', '×')
    await tick()
    assert.match(p.text('toast'), /Unfollowed Secret Creator 1/)
    if (dismissed) p.run('dismissToast()')
    p.node('discFollowInput').value = '@secret'
    await p.lock()
    assertLocked(p)
    assert.equal(p.text('toast'), '')
    assert.equal(p.node('toast').hidden, true)
    assert.equal(p.node('discFollowInput').value, '')
  }
})

test('a lock keeps a toast with an Undo, which never comes from Discover', async () => {
  const p = open()
  await p.start()
  p.run("toast('Removed a song', { label: 'Undo', onclick: () => {} })")
  await p.lock()
  assert.match(p.text('toast'), /Undo/)
})

test('a lock clears loaded topic rows, their follow marks and the topic name', async () => {
  const p = open()
  await p.start()
  p.press('discTopics', 'Music')
  await tick()
  assert.match(p.text('discBrowseCreators'), /Secret Creator 1.*Following/)
  assert.match(p.text('discBrowseTitle'), /Music/)
  await p.lock()
  assertLocked(p)
  assert.equal(p.text('discBrowseTitle'), '')
})

test('a topic answer from before the lock paints nothing', async () => {
  const p = open()
  await p.start()
  p.relay.hold = (path) => path === '/v1/discover/browse'
  p.press('discTopics', 'Music')
  await tick()
  await p.lock()
  await p.release()
  assertLocked(p)
  assert.equal(p.run('discState.browseCreators.length + discState.browseItems.length'), 0)
})

test('an unfollow answer from before the lock paints nothing and says nothing', async () => {
  const p = open()
  await p.start()
  p.relay.hold = (path, method) => method === 'DELETE'
  p.press('discCreators', '×')
  await tick()
  await p.lock()
  await p.release()
  assertLocked(p)
  assert.equal(p.text('toast'), '')
  assert.equal(p.run('discState.creators.length'), 0)
})

test('a film asked for before the lock does not open; the next film of a running queue does', async () => {
  const p = open()
  await p.start()
  p.relay.hold = (path) => path === '/v1/discover/watch'
  p.run("openDiscoverWatch('https://x/1', {})")
  await tick()
  await p.lock()
  await p.release()
  assert.equal(p.run('opened.length + videoQueue.length'), 0)
  assert.equal(p.text('toast'), '')

  await p.unlock()
  p.relay.hold = (path) => path === '/v1/discover/watch'
  p.run("openDiscoverWatch('https://x/2', {}, 0, '', { fromQueue: true })")
  await tick()
  await p.lock()
  await p.release()
  assert.equal(p.run('opened.length'), 1, 'the film that plays goes on')
})

for (const fails of [false, true]) {
  test(`a save ${fails ? 'refused after the lock says so without the title' : 'accepted after the lock says nothing'}`, async () => {
    const p = open()
    await p.start()
    p.relay.hold = (path) => path === '/v1/acquire'
    p.relay.fails = (path) => fails && path === '/v1/acquire'
    p.press('discFeedGrid', 'Add to PearTube')
    await tick()
    assert.equal(p.relay.held.length, 1)
    await p.lock()
    await p.release()
    if (fails) assert.match(p.text('toast'), /^A video could not be added\./)
    else assert.equal(p.text('toast'), '')
    assert.deepEqual(p.secrets(), [])
  })
}

// ---- The way out when a lock the page never saw left Discover empty.
for (const [path, asked] of [
  [CREATORS, [1, 1]],
  [FEED, [1, 1]]
]) {
  test(`opening Discover again fills it after ${path} stayed empty, also when the one repeat is used up`, async () => {
    const p = open()
    p.relay.noErrors = true
    await p.start()
    await p.lock()
    p.relay.empty = (asked) => asked === path
    await p.unlock()
    p.event()
    await tick()
    assert.doesNotMatch(p.text('discFeedGrid'), /Secret Film/)
    p.relay.empty = null
    p.relay.asked = []
    p.event()
    await tick()
    assert.deepEqual([p.count(CREATORS), p.count(FEED)], [0, 0], 'not by itself')
    await p.go('home')
    await p.go('discover')
    assertShown(p)
    assert.deepEqual([p.count(CREATORS), p.count(FEED)], asked)
    // With films on the page an opening asks for nothing.
    await p.go('home')
    await p.go('discover')
    assert.deepEqual([p.count(CREATORS), p.count(FEED)], asked)
  })
}

test('Refresh asks for an empty feed again, also when the one repeat is used up', async () => {
  const p = open()
  p.relay.noErrors = true
  p.relay.empty = (path) => path === FEED
  await p.start()
  await p.lock()
  await p.unlock()
  assert.doesNotMatch(p.text('discFeedGrid'), /Secret Film/)
  p.relay.empty = null
  p.relay.asked = []
  p.press('discCreators', 'Refresh')
  await tick()
  assertShown(p)
  assert.equal(p.count(FEED), 1)
})

test('opening Discover again asks for nothing while the vault is locked, or without a vault', async () => {
  for (const vault of [true, false]) {
    const p = open({ vault, follows: [] })
    await p.start()
    if (vault) await p.lock()
    p.relay.asked = []
    await p.go('home')
    await p.go('discover')
    assert.deepEqual([p.count(CREATORS), p.count(FEED)], [0, 0], `vault ${vault}`)
  }
})

test('topic rows show no follow marks before the first vault answer', async () => {
  const p = open()
  p.relay.hold = (path) => path === STATUS
  await p.start()
  p.press('discTopics', 'Music')
  await tick()
  assert.match(p.text('discBrowseCreators'), /Secret Creator 1.*Follow/)
  assert.doesNotMatch(p.text('discBrowseCreators'), /Following/)
  await p.release()
  assert.match(p.text('discBrowseCreators'), /Secret Creator 1.*Following/)
})

test('a lock gives every picture back, and a late picture is not kept', async () => {
  const p = open()
  await p.start()
  assert.ok(p.blobs.size >= 4)
  await p.lock()
  assert.equal(p.blobs.size, 0)
  p.relay.hold = (path) => path.startsWith('/v1/discover/thumb/')
  await p.unlock()
  await p.lock()
  await p.release()
  assert.equal(p.blobs.size, 0)
  assert.equal(p.run('discThumbs.size'), 0)
})

test('an observer callback from before the lock asks for no picture', async () => {
  const p = open({ io: true })
  await p.start()
  const boxes = p.boxes()
  assert.ok(boxes.length >= 4)
  await p.lock()
  p.relay.asked = []
  p.near(boxes)
  await tick()
  assert.deepEqual(p.relay.asked, [])
  assert.equal(p.run('discThumbs.size'), 0)
  await p.unlock()
  p.near(p.boxes())
  await tick()
  assert.ok(p.secrets().some((s) => s.startsWith('blob:')))
})

test('Open Channels leads to the vault', async () => {
  const p = open()
  await p.start()
  await p.lock()
  p.press('discFeedGrid', 'Open Channels')
  assert.equal(p.run('places.join()'), '#channels')
  assert.ok(p.node('vaultCard').scrolledTo)
})

// ---- An unlock: one load, drawn once.
test('an unlock shows loading once, then the films, and never an empty page', async () => {
  const clock = virtualClock()
  const p = open({ clock })
  p.run('render(); refresh()')
  await clock.until(5_000)
  p.relay.locked = true
  p.event()
  await clock.until(7_500)
  assertLocked(p)
  p.relay.asked = []
  for (const id of ['discFeedGrid', 'discTopics']) p.node(id).drawn = []
  p.relay.locked = false
  p.event()
  // The answer about the vault starts the load, before the page's own refresh, which waits 250 ms.
  await clock.until(7_500 + ANSWER_MS)
  assert.equal(p.count(CREATORS), 1)
  await clock.until(11_900)
  assertShown(p)
  const grid = p.node('discFeedGrid').drawn
  assert.equal(grid.length, 2, grid.join(' / '))
  assert.match(grid[0], /^Loading/)
  assert.match(grid[1], /Secret Film 1/)
  assert.ok(p.node('discTopics').drawn.length <= 3, 'loading, creators, films')
  assert.deepEqual([p.count(CREATORS), p.count(FEED)], [1, 1])
})

test('opening the page never shows an empty Discover before the films', async () => {
  const clock = virtualClock()
  const p = open({ clock })
  p.run('render(); refresh()')
  await clock.until(3_000)
  const grid = p.node('discFeedGrid').drawn.filter(Boolean)
  assert.equal(grid.length, 2, grid.join(' / '))
  assertShown(p)
})

for (const [what, seen] of [
  ['already lists it: no second load', true],
  ['misses it: one more load', false]
]) {
  test(`a follow answered after a lock and unlock, the new list ${what}`, async () => {
    const p = open()
    await p.start()
    p.relay.hold = (path, method) => method === 'POST' && path === CREATORS
    const followed = p.follow('3')
    await tick()
    const list = p.relay.follows
    if (!seen) p.relay.follows = list.slice(0, 2)
    await p.lock()
    p.relay.asked = []
    await p.unlock()
    p.relay.follows = list
    await p.release()
    await followed
    await tick()
    assert.match(p.text('discCreators'), /Secret Creator 3/)
    assert.deepEqual([p.count(CREATORS), p.count(FEED)], seen ? [1, 1] : [2, 2])
  })
}

test('one read of the vault at a time, however late its answer', async () => {
  const p = open()
  await p.start()
  p.relay.hold = (path) => path === STATUS
  for (let i = 0; i < 15; i++) {
    p.poll()
    p.event()
    await tick()
  }
  assert.equal(p.relay.reading, 1)
  await p.release()
})

test('control: without a vault relay events change nothing on the page', async () => {
  const p = open({ vault: false })
  await p.start()
  assertShown(p)
  p.event()
  await tick()
  p.event()
  await tick()
  assertShown(p)
  assert.deepEqual([p.count(CREATORS), p.count(FEED)], [1, 1])
  assert.ok(p.count(STATUS) <= 4, 'one state at the start and one per refresh')
  await p.follow('3')
  assert.match(p.text('discCreators'), /Secret Creator 3/)
})

// ---- Only a clear answer says how the vault is.
const vaultFails = (code) => (p) => (p.relay.fails = (path) => path === STATUS && code)
const vaultSays = (text) => (p) => (p.relay.raw = (path) => (path === STATUS ? text : undefined))
for (const [what, answer] of [
  ['401', vaultFails(401)],
  ['403', vaultFails(403)],
  ['500', vaultFails(500)],
  ['an empty 200', vaultSays('')],
  ['a broken 200', vaultSays('{"configured":')],
  ['null', vaultSays('null')],
  ['{}', vaultSays('{}')],
  ['no word on the lock', vaultSays('{"configured":true}')],
  ['no word on a vault', vaultSays('{"locked":false}')],
  ['text for true or false', vaultSays('{"configured":"no","locked":"no"}')]
]) {
  test(`${what} is no word on the vault: no names, no endless loading, and what was known stays`, async () => {
    const first = open({ seals: false })
    answer(first)
    await first.start()
    assert.deepEqual(first.secrets(), [])
    assert.match(
      first.text('discFeedGrid'),
      what === '401' ? /^Sign in with the access token/ : /if the vault is locked/
    )
    assert.equal(first.run('needsToken'), what === '401', 'the sign-in form')
    first.relay.fails = first.relay.raw = null
    first.run('needsToken = false; render()')
    await tick()
    first.run('render()')
    await tick()
    assertShown(first, 'the next clear answer')

    for (const locked of [true, false]) {
      const p = open({ seals: false })
      await p.start()
      if (locked) await p.lock()
      answer(p)
      await p.run('readVault()')
      await tick()
      if (locked) assertLocked(p)
      else assertShown(p)
    }
  })
}

test('a 401 whose body never comes asks for the sign-in at once', async () => {
  const p = open()
  vaultFails(401)(p)
  p.relay.stuck = (path) => path === STATUS
  await p.start()
  assert.equal(p.run('needsToken'), true)
  p.has('vaultRead')
  assert.equal(p.run('vaultRead'), null, 'the read is over')
})

test('a page that waits for the sign-in does not load for ever and asks for nothing', async () => {
  const p = open()
  p.run('needsToken = true; render()')
  await tick()
  assert.deepEqual(p.relay.asked, [])
  assert.doesNotMatch(p.text('discFeedGrid'), /Loading/)
})

// A relay with an access token, opened by a browser that has none yet.
async function signedOut() {
  const p = open()
  p.run('S.settings = null')
  p.relay.fails = (path) =>
    !p.run('token') && (path === STATUS || path === CREATORS || path === FEED) && 401
  await p.start()
  return p
}
const SIGN_IN = 'Sign in with the access token to see and follow creators.'

test('signed out, Discover asks for the sign-in and names nobody; signing in loads the list', async () => {
  const p = await signedOut()
  assert.equal(p.text('discFeedGrid'), SIGN_IN)
  assert.deepEqual(p.secrets(), [])
  p.node('tokenInput').value = 'synthetic'
  await p.run("$('authForm').onsubmit({ preventDefault() {} })")
  await tick()
  assertShown(p)
  assert.doesNotMatch(p.text('discFeedGrid'), /Sign in/)
})

// Signed out, with the first vault read still on its way when the creators answer 401.
async function signedOutWaiting(opts) {
  const p = open(opts)
  p.run('S.settings = null')
  p.relay.fails = (path) =>
    (p.run('token') !== 'synthetic' &&
      [STATUS, CREATORS, FEED, '/v1/settings'].includes(path) &&
      401) ||
    false
  p.relay.hold = (path) => path === STATUS
  p.run('render()')
  await tick()
  assert.equal(p.node('authForm').hidden, false)
  assert.equal(p.relay.held.length, 1)
  return p
}
const signIn = (p, token = 'synthetic') => {
  p.node('tokenInput').value = token
  return p.run("$('authForm').onsubmit({ preventDefault() {} })")
}
const assertSignedIn = (p) => {
  assert.equal(p.node('authForm').hidden, true)
  assert.equal(p.run('needsToken'), false)
}

test('a vault read from before the sign-in that answers 401 after it changes nothing', async () => {
  const p = await signedOutWaiting()
  p.relay.hold = null
  await signIn(p)
  await tick()
  assert.deepEqual(p.relay.tokens, ['', 'Bearer synthetic'], 'one new read, at once')
  assertShown(p)
  await p.release()
  assertSignedIn(p)
  assertShown(p)
  assert.deepEqual(p.relay.tokens, ['', 'Bearer synthetic'])
})

test('a vault read from before the sign-in that never answers holds nothing up', async () => {
  const clock = virtualClock()
  const p = open({ clock })
  p.run('S.settings = null')
  p.relay.fails = (path) => !p.run('token') && [STATUS, CREATORS, FEED].includes(path) && 401
  p.relay.hold = (path) => path === STATUS
  p.run('render()')
  await clock.until(1_000)
  p.relay.hold = null
  const signed = signIn(p)
  await clock.until(3_000)
  await signed
  assertShown(p)
  await clock.until(SILENCE_MS + 5_000)
  assertSignedIn(p)
  assertShown(p)
})

test('the end of a dropped vault read leaves the new one alone', async () => {
  const p = await signedOutWaiting()
  await signIn(p)
  await tick()
  assert.equal(p.relay.held.length, 2, 'both on their way')
  p.relay.held.shift()()
  await tick()
  assertSignedIn(p)
  assert.equal(p.run('Boolean(vaultRead)'), true)
  assert.equal(p.run('vaultPause'), 0)
  assert.equal(p.run('vaultError'), null)
  await p.release()
  assertShown(p)
})

test('a dropped vault read does not say how the vault is', async () => {
  const p = open()
  p.run('S.settings = null')
  p.relay.fails = (path) => !p.run('token') && [CREATORS, FEED].includes(path) && 401
  p.relay.locked = true
  p.relay.hold = (path) => path === STATUS
  p.run('render()')
  await tick()
  p.relay.locked = false
  await signIn(p)
  await tick()
  p.relay.held.shift()()
  await tick()
  assert.equal(p.run('S.vault'), null)
  await p.release()
  assertShown(p)
})

test('any request from before the sign-in that answers 401 after it leaves the form hidden', async () => {
  const p = await signedOut()
  p.relay.fails = () => !p.run('token') && 401
  p.relay.hold = (path) => path === '/v1/jobs'
  const old = p.run("api('/v1/jobs')")
  await tick()
  p.relay.hold = null
  await signIn(p)
  await tick()
  await Promise.all([p.release(), assert.rejects(old, /access token/)])
  assertSignedIn(p)
  assertShown(p)
})

test('an old 401 while a wrong token is checked: the form stays and says the token did not work', async () => {
  const p = await signedOutWaiting()
  p.relay.hold = (path) => path === '/v1/settings'
  const check = signIn(p, 'wrong')
  await tick()
  assert.equal(p.relay.held.length, 2)
  p.relay.held.shift()()
  await tick()
  assert.equal(p.node('authForm').hidden, false)
  await p.release()
  await check
  assert.equal(p.node('authForm').hidden, false)
  assert.equal(p.text('authMsg'), 'That token did not work.')
  assert.equal(p.text('discFeedGrid'), SIGN_IN)
  p.relay.hold = null
  await signIn(p)
  await tick()
  assertSignedIn(p)
  assertShown(p)
})

for (const path of [STATUS, CREATORS]) {
  test(`control: a 401 for the current token brings the sign-in form back: ${path}`, async () => {
    const p = await signedOut()
    await signIn(p)
    await tick()
    assertSignedIn(p)
    p.relay.fails = (asked) => asked === path && 401
    p.has(path === STATUS ? 'readVault' : 'reloadDiscover')
    await p.run(path === STATUS ? 'readVault()' : 'reloadDiscover()')
    await tick()
    assert.equal(p.node('authForm').hidden, false)
    assert.equal(p.run('needsToken'), true)
  })
}

test('a follow while signed out sends nothing and asks for the sign-in', async () => {
  const p = await signedOut()
  await p.follow('3')
  assert.equal(p.count('POST ' + CREATORS), 0)
  assert.equal(p.text('discFollowMsg'), SIGN_IN)
})

test('control: a topic opened while signed out shows its own rows', async () => {
  const p = await signedOut()
  p.press('discTopics', 'Music')
  await tick()
  assert.match(p.text('discBrowseTitle'), /Music/)
  assert.match(p.text('discFeedGrid'), /Secret Film 1/)
  assert.doesNotMatch(p.text('discFeedGrid'), /Sign in/)
})

test('control: a page that was refused the vault asks again every few seconds, as it says', async () => {
  const clock = virtualClock()
  const p = open({ clock })
  p.run('S.settings = null')
  vaultFails(403)(p)
  p.run('render(); refresh()')
  await clock.until(3_000)
  const before = p.count(STATUS)
  assert.match(p.text('discFeedGrid'), /asks again every few seconds/)
  await clock.until(15_000)
  assert.equal(p.count(STATUS) - before, 3, 'once per 4-second check')
})

test('a follow without owner rights sends nothing and says the reason of the relay', async () => {
  const p = open()
  vaultFails(403)(p)
  await p.start()
  await p.follow('3')
  assert.equal(p.count('POST ' + CREATORS), 0)
  assert.equal(p.text('discFollowMsg'), 'made-up failure')
})

test('before the first vault answer every topic Follow button is off and looks the same', async () => {
  const p = open()
  p.relay.hold = (path) => path === STATUS
  await p.start()
  p.press('discTopics', 'Music')
  await tick()
  const buttons = () =>
    p
      .node('discBrowseCreators')
      .all()
      .filter((n) => String(n.attrs['data-fk']).startsWith('disc-bfollow-'))
      .map((n) => [n.textContent, n.attrs.disabled, n.attrs.class])
  const off = ['Follow', true, 'btn']
  assert.deepEqual(buttons(), [off, off, off])
  await p.release()
  const followed = ['Following', true, 'btn quiet']
  assert.deepEqual(buttons(), [followed, followed, ['Follow', false, 'btn']])
})

test('a follow that waited for the vault across a lock and unlock is dropped', async () => {
  const p = open()
  p.relay.hold = (path) => path === STATUS
  await p.start()
  const follow = p.follow('3')
  await tick()
  await p.lock()
  await p.unlock()
  await p.release()
  await follow
  assert.equal(p.count('POST ' + CREATORS), 0)
  assertShown(p)
})

test('control: without owner rights the page shows no names and asks at most once per redraw', async () => {
  const p = open({ owner: false })
  await p.start()
  p.event()
  await tick()
  p.event()
  await tick()
  assert.match(p.text('discFeedGrid'), /if the vault is locked/)
  assert.deepEqual(p.secrets(), [])
  assert.ok(p.count(STATUS) <= 4, `asked ${p.count(STATUS)} times`)
})
