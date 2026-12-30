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

class Node {
  constructor(attrs = {}, kids = []) {
    this.dataset = {}
    this.attrs = attrs
    this.value = ''
    this.hidden = false
    this.classes = new Set()
    this.classList = {
      toggle: (name, on) => (on ? this.classes.add(name) : this.classes.delete(name)),
      contains: (name) => this.classes.has(name)
    }
    this.replaceChildren(...kids)
  }
  replaceChildren(...kids) {
    this.kids = kids.flat(9).filter((k) => k !== null && k !== undefined && k !== false)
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
const FEED = '/v1/discover/feed'
const CREATORS = '/v1/discover/creators'
const STATUS = '/v1/vault/status'

// seals: the relay hides the follow list while its vault is locked, as the apps do. A relay without that rule goes
// on answering with the names, and the page has to hide them all the same.
function open({ vault = true, owner = true, seals = true, follows = [1, 2] } = {}) {
  const relay = { locked: false, follows: follows.map(creator), asked: [], held: [], hold: null }
  const status = () => ({ configured: vault, locked: vault && relay.locked, slots: [] })
  const hidden = () => seals && relay.locked
  const answer = (path, method, body) => {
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
  const fetch = async (url, { method = 'GET', body } = {}) => {
    const path = url.split('?')[0]
    relay.asked.push(method === 'GET' ? path : method + ' ' + path)
    const [code, data] = answer(path, method, body ? JSON.parse(body) : null)
    if (relay.hold?.(path, method)) await new Promise((resolve) => relay.held.push(resolve))
    return {
      status: code,
      ok: code < 400,
      json: async () => JSON.parse(JSON.stringify(data)),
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
  const ctx = vm.createContext({
    $,
    h: (tag, attrs, ...kids) => new Node(attrs || {}, kids),
    fetch,
    URLSearchParams,
    URL: { createObjectURL: (path) => 'blob:' + path, revokeObjectURL: () => {} },
    document: {
      visibilityState: 'visible',
      addEventListener: (name, listener) => (listeners[name] = listener),
      querySelectorAll: () => everything().filter((n) => n.dataset.dthumb)
    },
    setInterval: (run) => (listeners.poll = run),
    setTimeout: () => 0,
    clearTimeout: () => {}
  })
  // `window` of the page: no IntersectionObserver, so every picture is asked for at once.
  ctx.window = ctx
  vm.runInContext(
    `const S = { settings: ${owner ? '{}' : 'null'}, vault: null, entries: [], jobs: [], status: {} }
    let token = '', needsToken = false, tab = 'discover', pressing = false, refreshQueued = false, blocked = false
    const videoQueue = [], events = {}, toasts = []
    let extCfg = null, extCfgLoaded = false
    const playerBlocking = () => blocked
    const toast = text => toasts.push(text)
    const noop = () => {}
    const noticeJobs = noop, restoreMusic = noop, paintBoot = noop, pollMirrors = noop, srcActive = noop
    const askGlobal = async () => {}
    const plugin = () => ({})
    const render = () => { if (tab === 'discover') renderDiscover() }
    const soon = () => refresh()
    const redrawKeepingFocus = (box, kids) => box.replaceChildren(...kids)
    const visitedShelves = () => [], libraryTiles = () => [], artistList = () => []
    const sourceLabel = name => name, duration = String
    const signInFirst = () => new Error('sign in')
    ` +
      fn('authHeaders') +
      between('async function api (', 'let toastTimer') +
      between('const sayTimers = ', '// The button is off') +
      between('async function act (', 'function copyText') +
      between('async function refresh ()', 'let settingsLoaded') +
      between('const hueOf = ', "$('discAsk').onclick") +
      between("$('vaultUnlockPassBtn').onclick", "$('pairStartBtn').onclick") +
      between('events.onmessage = ', 'setInterval(() => { if (tvsOpen()'),
    ctx
  )
  const run = (code) => vm.runInContext(code, ctx)
  return {
    relay,
    run,
    text: (id) => $(id).textContent,
    comeBack: () => listeners.visibilitychange?.(),
    poll: () => listeners.poll(),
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
    assert.ok(p.secrets().some((s) => s === 'blob:/v1/discover/thumb/film1'))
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

for (const [who, opts] of [
  ['without a vault', { vault: false }],
  ['without owner rights', { owner: false }]
]) {
  test(`control: ${who} relay events change nothing on the page`, async () => {
    const p = open(opts)
    await p.start()
    assertShown(p)
    p.event()
    p.event()
    await tick()
    assertShown(p)
    assert.deepEqual([p.count(CREATORS), p.count(FEED)], [1, 1])
    assert.equal(p.count(STATUS), opts.owner === false ? 0 : 3, 'one state per refresh, as before')
    await p.follow('3')
    assert.match(p.text('discCreators'), /Secret Creator 3/)
  })
}
