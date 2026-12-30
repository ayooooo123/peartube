// The Discover feed answers with the rows it saved last and refreshes them behind. The saved rows show whom a person
// follows, so they obey the vault, a lock and an unfollow like the follow list does. Creators are synthetic.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import { createDiscover } from '../src/discover.js'
import { createVaultManager } from '../src/vault.js'

const PLAIN = 'discover-feed.json'
const SEALED = 'discover-feed.enc'
const TEN_MINUTES = 10 * 60 * 1000
const channelId = (n) => `UC${String(n).padStart(22, 'x')}`
const creatorId = (n) => `youtube:${channelId(n)}`
const titles = (feed) => feed.items.map((i) => i.title).sort()

function rss(n, version) {
  const videoId = `${version}v${String(n).padStart(9, '0')}`
  return `<feed><title>Secret Creator ${n}</title><entry><yt:videoId>${videoId}</yt:videoId>
<yt:channelId>${channelId(n)}</yt:channelId><title>Secret Title ${n} v${version}</title>
<author><name>Secret Creator ${n}</name></author><published>2026-12-0${version}T00:00:00+00:00</published>
<media:thumbnail url="https://img.example/${videoId}.jpg"/></entry></feed>`
}

// A pretend YouTube. `hold()` keeps every answer back until `release()`; a creator in `dead` fails.
function createSite() {
  const site = { version: 1, dead: new Set(), offline: false, asked: [], pictures: [] }
  let gate = null
  let open = null
  site.hold = () => {
    gate = new Promise((resolve) => (open = resolve))
  }
  site.release = () => {
    open?.()
    gate = null
  }
  site.fetchBytes = async (url) => {
    if (url.startsWith('https://img.example/')) {
      site.pictures.push(url)
      return { status: 200, headers: {}, body: b4a.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]) }
    }
    const n = Number(/channel_id=UCx*(\d+)/.exec(url)?.[1] ?? 0)
    if (n) site.asked.push(n)
    const { version } = site
    await gate
    if (!n || site.offline || site.dead.has(n)) throw new Error('site unreachable')
    return { status: 200, headers: {}, body: b4a.from(rss(n, version)) }
  }
  return site
}

function setup(t, { vault = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'discover-feed-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const site = createSite()
  const clock = { now: Date.parse('2026-12-10T00:00:00Z') }
  const slot = { kind: 'passphrase', passphrase: 'feed-vault-pass', iterations: 10_000 }
  const setupVault = (v) =>
    v.setup({ payload: { masterSeed: '11'.repeat(32) }, metadata: {}, slot })
  if (vault) setupVault(createVaultManager(dir))
  // One app session on this folder: a new session is a restart.
  const start = () => {
    const v = createVaultManager(dir)
    if (v.isConfigured()) v.unlock({ passphrase: slot.passphrase })
    const session = { vault: v, updates: 0, setupVault: () => setupVault(v) }
    session.unlock = () => v.unlock({ passphrase: slot.passphrase })
    session.discover = createDiscover({
      storage: dir,
      fetchBytes: site.fetchBytes,
      now: () => clock.now,
      isVaultConfigured: () => v.isConfigured(),
      isVaultLocked: () => v.isLocked(),
      encryptAtRest: (p) => v.encryptPayload(p),
      decryptAtRest: (e) => (e ? v.decryptPayload(e.nonce, e.ct) : null),
      onchange: () => session.updates++
    })
    session.follow = (n) =>
      session.discover.followCreator({
        source: 'youtube',
        channelId: channelId(n),
        name: `Secret Creator ${n}`,
        url: `https://www.youtube.com/channel/${channelId(n)}`
      })
    return session
  }
  return { dir, site, clock, start }
}

// Long enough for every pretend request that works. A failing one is tried again after a pause: use `updated`.
const settle = async () => {
  for (let i = 0; i < 300; i++) await new Promise((resolve) => setImmediate(resolve))
}

async function updated(app, count) {
  for (let i = 0; i < 500 && app.updates < count; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  await settle()
  assert.equal(app.updates, count)
}

// The feed while the sites keep their answers back: it has to come without them.
async function feedAtOnce(app) {
  let timer
  const late = new Promise((resolve) => (timer = setTimeout(resolve, 3000, null)))
  const feed = await Promise.race([app.discover.feed(), late])
  clearTimeout(timer)
  assert.ok(feed, 'the feed must not wait for a site')
  return feed
}

function savedFile(ctx, name) {
  const path = join(ctx.dir, name)
  assert.ok(existsSync(path), `${name} is saved`)
  return readFileSync(path, 'utf8')
}

// A session that followed `count` creators and showed their feed once, then stopped.
async function seed(ctx, count) {
  const first = ctx.start()
  for (let n = 1; n <= count; n++) await first.follow(n)
  await first.discover.feed()
  first.discover.close?.()
  ctx.site.asked.length = 0
  return first
}

function savedText(dir) {
  return readdirSync(dir)
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile())
    .map((path) => readFileSync(path, 'latin1'))
    .join('\n')
}

for (const vault of [false, true]) {
  test(`the first feed after a restart answers before any site does${vault ? ', vault on' : ''}`, async (t) => {
    const ctx = setup(t, { vault })
    await seed(ctx, 6)
    ctx.site.version = 2
    ctx.site.hold()
    const app = ctx.start()

    const first = await feedAtOnce(app)
    assert.equal(first.items.length, 6)
    assert.ok(
      titles(first).every((title) => title.endsWith('v1')),
      'the rows are the saved ones'
    )
    assert.equal(first.refreshing, true)
    assert.equal(app.updates, 0)

    // The picture of a saved row has to load too.
    const picture = await app.discover.thumb(first.items[0].thumbnail.split('/').pop())
    assert.equal(picture?.type, 'image/jpeg')
    assert.equal(ctx.site.pictures.length, 1)

    ctx.site.release()
    await settle()
    assert.equal(app.updates, 1, 'one update for the whole round')
    const second = await app.discover.feed()
    assert.ok(titles(second).every((title) => title.endsWith('v2')))
    assert.equal(second.refreshing, false)
    assert.deepEqual([...ctx.site.asked].sort(), [1, 2, 3, 4, 5, 6], 'every site asked once')
    await settle()
    assert.equal(app.updates, 1, 'reading the new rows starts no other round')
  })
}

test('rows older than ten minutes are shown at once too, and unchanged ones send no update', async (t) => {
  const ctx = setup(t)
  const app = ctx.start()
  await app.follow(1)
  await app.discover.feed()
  const before = app.updates
  ctx.clock.now += TEN_MINUTES
  ctx.site.hold()
  const feed = await feedAtOnce(app)
  assert.deepEqual(titles(feed), ['Secret Title 1 v1'])
  assert.equal(feed.refreshing, true)
  ctx.site.release()
  await settle()
  assert.equal(app.updates, before)
  assert.equal(ctx.site.asked.length, 2)
})

test('an explicit refresh waits for the new rows', async (t) => {
  const ctx = setup(t)
  await seed(ctx, 2)
  ctx.site.version = 2
  const app = ctx.start()
  const feed = await app.discover.feed({ refresh: true })
  assert.deepEqual(titles(feed), ['Secret Title 1 v2', 'Secret Title 2 v2'])
  assert.equal(feed.refreshing, false)
})

test('with the vault on, the saved files hold no creator, title or link', async (t) => {
  const ctx = setup(t, { vault: true })
  await seed(ctx, 3)
  assert.equal(existsSync(join(ctx.dir, SEALED)), true)
  assert.equal(existsSync(join(ctx.dir, PLAIN)), false)
  assert.equal(statSync(join(ctx.dir, SEALED)).mode & 0o777, 0o600)
  const text = savedText(ctx.dir)
  for (const secret of ['Secret', 'youtube', 'img.example', channelId(1), '1v000000001']) {
    assert.equal(text.includes(secret), false, `found "${secret}"`)
  }
})

test('without a vault the rows are private to the user, and setting one up seals them', async (t) => {
  const ctx = setup(t)
  await seed(ctx, 2)
  savedFile(ctx, PLAIN)
  assert.equal(statSync(join(ctx.dir, PLAIN)).mode & 0o777, 0o600)
  const app = ctx.start()
  app.setupVault()
  app.discover.reloadFromVault()
  assert.equal(existsSync(join(ctx.dir, PLAIN)), false)
  assert.equal(savedText(ctx.dir).includes('Secret'), false)
  assert.equal((await ctx.start().discover.feed()).items.length, 2)
})

test('a lock during a refresh leaves no rows in memory and writes none', async (t) => {
  const ctx = setup(t, { vault: true })
  await seed(ctx, 6)
  const app = ctx.start()
  ctx.site.version = 2
  ctx.site.hold()
  const shown = await feedAtOnce(app)
  const saved = savedFile(ctx, SEALED)
  app.discover.clearForVaultLock()
  app.vault.lock()
  ctx.site.release()
  await settle()
  assert.equal(savedFile(ctx, SEALED), saved)
  assert.equal(existsSync(join(ctx.dir, PLAIN)), false)
  assert.equal(app.updates, 0)
  assert.deepEqual((await app.discover.feed()).items, [])
  assert.equal(ctx.site.asked.length, 4, 'creators still waiting in the round are not asked')
  assert.equal(await app.discover.thumb(shown.items[0].thumbnail.split('/').pop()), null)

  app.unlock()
  app.discover.reloadFromVault()
  assert.equal((await app.discover.feed()).items.length, 6, 'the unlock brings the rows back')
})

test('a feed call that waits when the vault locks answers with nothing', async (t) => {
  const ctx = setup(t, { vault: true })
  await seed(ctx, 2)
  const app = ctx.start()
  ctx.site.hold()
  const waiting = app.discover.feed({ refresh: true })
  app.discover.clearForVaultLock()
  app.vault.lock()
  ctx.site.release()
  const feed = await waiting
  assert.deepEqual([feed.creators, feed.items, feed.errors], [[], [], []])
})

test('an unfollow during a refresh removes the rows from the answer and from the disk', async (t) => {
  const ctx = setup(t)
  await seed(ctx, 6)
  const app = ctx.start()
  ctx.site.hold()
  await feedAtOnce(app)
  // 1 is being asked now or waits its turn; so does 6.
  for (const n of [1, 6]) await app.discover.unfollowCreator(creatorId(n))
  const gone = () => /Secret (?:Title|Creator) [16]\b/.test(savedText(ctx.dir))
  assert.equal(gone(), false, 'gone at once')
  ctx.site.version = 2
  ctx.site.release()
  await settle()
  assert.equal(gone(), false, 'the running request does not bring them back')
  assert.equal((await app.discover.feed()).items.length, 4)
})

test('a closed session writes nothing over the next one', async (t) => {
  const ctx = setup(t)
  await seed(ctx, 2)
  const old = ctx.start()
  ctx.site.hold()
  await feedAtOnce(old)
  old.discover.close()
  const next = ctx.start()
  await next.discover.unfollowCreator(creatorId(1))
  const saved = savedFile(ctx, PLAIN)
  ctx.site.release()
  await settle()
  assert.equal(savedFile(ctx, PLAIN), saved)
  assert.equal(old.updates, 0)
})

test('a saved file that cannot be used starts empty and is replaced', async (t) => {
  const ctx = setup(t)
  await seed(ctx, 1)
  const path = join(ctx.dir, PLAIN)
  const good = savedFile(ctx, PLAIN)
  const rows = (row) => JSON.stringify({ version: 1, feeds: [{ id: creatorId(1), rows: [row] }] })
  const cases = {
    empty: '',
    truncated: good.slice(0, good.length / 2),
    binary: '\u0000\u0001\u0002',
    'old format': JSON.stringify({ version: 0, items: [] }),
    'wrong shape': JSON.stringify({ version: 1, feeds: [null, 7, { id: creatorId(1) }] }),
    'bad rows': rows({ item: { id: 'x' }, thumbs: null }),
    'null row': rows(null)
  }
  for (const [name, text] of Object.entries(cases)) {
    writeFileSync(path, text)
    const app = ctx.start()
    assert.deepEqual(titles(await app.discover.feed()), ['Secret Title 1 v1'], name)
    assert.equal(savedFile(ctx, PLAIN), good, `${name}: a good file again`)
    app.discover.close()
  }
  assert.equal(
    readdirSync(ctx.dir).some((name) => name.includes('.corrupt')),
    false,
    'no copy of the rows is left behind'
  )
})

test('rows sealed by another vault are dropped', async (t) => {
  const ctx = setup(t, { vault: true })
  await seed(ctx, 1)
  const path = join(ctx.dir, SEALED)
  const sealed = JSON.parse(savedFile(ctx, SEALED))
  sealed.ct = sealed.ct.replace(/^../, (byte) => (byte === '00' ? '11' : '00'))
  writeFileSync(path, JSON.stringify(sealed))
  assert.deepEqual(titles(await ctx.start().discover.feed()), ['Secret Title 1 v1'])
})

test('a disk that refuses the write costs only the saved copy', async (t) => {
  const ctx = setup(t)
  mkdirSync(join(ctx.dir, PLAIN))
  const app = ctx.start()
  await app.follow(1)
  await app.follow(2)
  assert.equal((await app.discover.feed()).items.length, 2)
  await app.discover.unfollowCreator(creatorId(1))
  assert.deepEqual(titles(await app.discover.feed()), ['Secret Title 2 v1'])
  assert.equal((await ctx.start().discover.feed()).items.length, 1)
})

test('an offline start shows the saved rows, then the errors, without a loop', async (t) => {
  const ctx = setup(t)
  await seed(ctx, 3)
  ctx.site.offline = true
  const app = ctx.start()
  assert.equal((await app.discover.feed()).items.length, 3)
  await updated(app, 1)
  const asked = ctx.site.asked.length
  // An app reloads on every update; that must not start the next round.
  for (let i = 0; i < 5; i++) {
    const feed = await app.discover.feed()
    assert.equal(feed.items.length, 3)
    assert.equal(feed.errors.length, 3)
    assert.equal(feed.refreshing, false)
    await settle()
  }
  assert.equal(app.updates, 1)
  assert.equal(ctx.site.asked.length, asked)
  const forced = await app.discover.feed({ refresh: true })
  assert.deepEqual([forced.items.length, forced.errors.length], [3, 3])

  ctx.site.offline = false
  ctx.clock.now += 60_000
  assert.equal((await app.discover.feed()).refreshing, true, 'asked again a minute later')
  await settle()
  assert.deepEqual((await app.discover.feed()).errors, [])
})

test('one dead site keeps its old rows and names itself', async (t) => {
  const ctx = setup(t)
  await seed(ctx, 3)
  ctx.site.version = 2
  ctx.site.dead.add(2)
  const app = ctx.start()
  await app.discover.feed()
  await updated(app, 1)
  const feed = await app.discover.feed()
  assert.deepEqual(titles(feed), ['Secret Title 1 v2', 'Secret Title 2 v1', 'Secret Title 3 v2'])
  assert.deepEqual(
    feed.errors.map((e) => e.creatorId),
    [creatorId(2)]
  )
})

test('two feed calls at once ask each site once and send one update', async (t) => {
  const ctx = setup(t)
  await seed(ctx, 9)
  ctx.site.version = 2
  const app = ctx.start()
  ctx.site.hold()
  const both = await Promise.all([feedAtOnce(app), feedAtOnce(app)])
  for (const feed of both) assert.equal(feed.refreshing, true)
  assert.equal(ctx.site.asked.length, 4, 'four sites at a time, not eight')
  // A pull to refresh in the middle of the round joins it.
  const forced = app.discover.feed({ refresh: true })
  ctx.site.release()
  assert.ok(titles(await forced).every((title) => title.endsWith('v2')))
  await settle()
  assert.equal(ctx.site.asked.length, 9)
  assert.equal(app.updates, 1)
})

test('a filter answers from the saved rows and refreshes only what it shows', async (t) => {
  const ctx = setup(t)
  await seed(ctx, 3)
  const app = ctx.start()
  const feed = await app.discover.feed({ creator: creatorId(2) })
  assert.deepEqual(titles(feed), ['Secret Title 2 v1'])
  await settle()
  assert.deepEqual(ctx.site.asked, [2])
  assert.deepEqual((await app.discover.feed({ source: 'rumble' })).items, [])
  assert.equal((await app.discover.feed({ source: 'youtube' })).items.length, 3)
})

test('a creator followed just now is waited for, the others are not', async (t) => {
  const ctx = setup(t)
  await seed(ctx, 2)
  ctx.site.version = 2
  const app = ctx.start()
  await app.follow(3)
  assert.deepEqual(titles(await app.discover.feed()), [
    'Secret Title 1 v1',
    'Secret Title 2 v1',
    'Secret Title 3 v2'
  ])
})

test('rows left behind by a stop in the middle of an unfollow are removed at the next start', async (t) => {
  const ctx = setup(t)
  await seed(ctx, 2)
  const list = join(ctx.dir, 'discover.json')
  const follows = JSON.parse(readFileSync(list, 'utf8'))
  follows.creators = follows.creators.filter((c) => c.id !== creatorId(1))
  writeFileSync(list, JSON.stringify(follows))
  ctx.start()
  assert.equal(savedText(ctx.dir).includes('Secret Title 1'), false)
})

test('the saved file stays small for 200 creators', async (t) => {
  const ctx = setup(t)
  const many = (n) => {
    const entries = Array.from({ length: 15 }, (_, k) => {
      const id = `${String(n).padStart(6, '0')}v${String(k).padStart(4, '0')}`
      return `<entry><yt:videoId>${id}</yt:videoId><title>${'t'.repeat(300)}</title><published>2026-12-01T00:00:${String(k).padStart(2, '0')}+00:00</published></entry>`
    })
    return `<feed><title>C</title>${entries.join('')}</feed>`
  }
  ctx.site.fetchBytes = async (url) => ({
    status: 200,
    headers: {},
    body: b4a.from(many(Number(/channel_id=UCx*(\d+)/.exec(url)[1])))
  })
  const creators = Array.from({ length: 200 }, (_, i) => ({
    id: creatorId(i),
    source: 'youtube',
    name: `Creator ${i}`,
    url: `https://www.youtube.com/channel/${channelId(i)}`,
    channelId: channelId(i)
  }))
  writeFileSync(join(ctx.dir, 'discover.json'), JSON.stringify({ version: 1, creators }))
  await seed(ctx, 0)
  const saved = JSON.parse(savedFile(ctx, PLAIN))
  assert.equal(saved.feeds.flatMap((f) => f.rows).length, 500)
  assert.ok(statSync(join(ctx.dir, PLAIN)).size < 1024 * 1024)
  assert.equal((await ctx.start().discover.feed()).items.length, 40)
})
