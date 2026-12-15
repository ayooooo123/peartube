#!/usr/bin/env node
// The Pixel 5a release gate as one scripted run (at most 15 minutes):
//
//   node scripts/e2e-device-gate.mjs --serial 17051JECB02490 [--pkg com.peartube.app.dev]
//        [--query "<Find search>"] [--only flow,flow] [--label key=value] [--out dir]
//
// Flows: launch, watch_home, find_search, external_video_play, save_video, save_audio, listen_playback,
// offline_playback, clear_cache, follow_unfollow, crash_buffer. Each flow polls the UI dump or the media
// session under its own time limit and ends in a screenshot; the run ends in a PASS/FAIL table and results.json.
// --label overrides one UI label (see LABELS); a wrong label makes its flow fail, which is the control check.
//
// Device rules: the run holds /usr/bin/lockf /tmp/pixel5a.lock, refuses a phone whose ro.serialno or codename
// differ, refuses when another process names the phone, launches with `am start -n` (never monkey), and always
// turns the app's networking back on in a finally block and reads it back.
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  Flow,
  Phone,
  norm,
  otherDrivers,
  resolveDevice,
  sleep
} from './lib/android-gate-device.mjs'
import { assertDevPackage } from './lib/tv-adb-inspect.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const LOCK = '/tmp/pixel5a.lock'
const CODENAME = 'barbet'
const RUN_LIMIT_MS = 14.5 * 60_000
const MAX_VIDEO_S = 7 * 60

const LABELS = {
  home: 'Home',
  watch: 'Watch',
  listen: 'Listen',
  find: 'Find',
  watchAll: 'All',
  watchMovies: 'Movies',
  watchCreators: 'Creators',
  watchClips: 'Clips',
  resultSave: 'Save',
  watchButton: 'Watch',
  saveVideo: 'Save video',
  saveAudio: 'Save audio',
  inLibrary: 'In library',
  savedOnDevice: 'Saved on device',
  listenForYou: 'For You',
  listenTracks: 'Tracks',
  quickPicks: 'Quick Picks',
  settings: 'Settings',
  settingsMedia: 'Media',
  clearCache: 'Clear Cache',
  follow: 'Follow',
  following: 'Following'
}

const { values: opts } = parseArgs({
  options: {
    serial: { type: 'string' },
    pkg: { type: 'string', default: 'com.peartube.app.dev' },
    query: { type: 'string', default: 'Daft Punk Around the World' },
    only: { type: 'string' },
    label: { type: 'string', multiple: true, default: [] },
    out: { type: 'string' }
  }
})
if (!opts.serial) throw new Error('--serial is required; the gate never picks a phone on its own.')
assertDevPackage('phone', opts.pkg)
const L = { ...LABELS }
for (const kv of opts.label) {
  const [key, ...rest] = kv.split('=')
  if (!(key in LABELS))
    throw new Error(`Unknown --label ${key}. Known: ${Object.keys(LABELS).join(', ')}`)
  L[key] = rest.join('=')
}

// Hold the phone lock for the whole run: re-run this script under lockf, which fails at once when it is held.
if (process.env.PT_GATE_LOCK !== LOCK) {
  const r = spawnSync(
    '/usr/bin/lockf',
    ['-t', '0', LOCK, process.execPath, ...process.argv.slice(1)],
    {
      stdio: 'inherit',
      env: { ...process.env, PT_GATE_LOCK: LOCK }
    }
  )
  if (r.status === 75) console.error(`${LOCK} is held: another run drives the phone.`)
  process.exit(r.status ?? 1)
}

const device = resolveDevice(opts.serial, CODENAME)
const drivers = otherDrivers([...new Set([opts.serial, device.id])])
if (drivers.length) throw new Error(`Another process drives the phone:\n${drivers.join('\n')}`)
const phone = new Phone(device, opts.pkg)
// A UI dump that runs on the phone right now belongs to another driver (adb over a different id, a second Mac).
if (phone.shell('pidof uiautomator || true').trim()) {
  await sleep(3000)
  if (phone.shell('pidof uiautomator || true').trim())
    throw new Error('Another driver runs uiautomator on the phone.')
}
if (!phone.shell(`pm list packages ${opts.pkg}`).includes(`package:${opts.pkg}`)) {
  throw new Error(`${opts.pkg} is not installed on ${device.model}.`)
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const OUT = opts.out || join(ROOT, 'android/build/e2e-device-gate', stamp)
mkdirSync(OUT, { recursive: true })

// ---------- UI helpers ----------

const is = (s) => (ns) => ns.find((n) => n.text === s || n.desc === s)
const has = (re) => (ns) => ns.find((n) => re.test(n.text) || re.test(n.desc))
const screenH = (ns) => Math.max(...ns.map((n) => n.b))
const inApp = (ns) => ns.some((n) => n.pkg === opts.pkg)
const anchor = (ns) => ns.find((n) => n.res === 'nav.anchor' || n.desc.startsWith('Navigation:'))
const roomTab = (ns, name) => ns.find((n) => n.text === name && n.y > screenH(ns) * 0.85)
const roomBar = (ns) =>
  inApp(ns) && (anchor(ns) || [L.home, L.watch, L.listen, L.find].every((r) => roomTab(ns, r)))
// Rows match the whole title: a prefix would also match an older "<title> (HD)" saved by an earlier run.
const titleHint = (title) => norm(title)
const sameTitle = (title) => (n) => norm(n.text) === titleHint(title)
const sizeText = /\b\d+(\.\d+)? ?(KB|MB|GB)\b/

// Leaves sub-screens with BACK until the room bar shows; starts the app again if it left the foreground.
async function backToRooms(f) {
  for (let i = 0; i < 5; i++) {
    const ns = phone.nodes()
    if (ns.length && roomBar(ns)) return ns
    if (ns.length && !inApp(ns)) phone.launch()
    else phone.key('KEYCODE_BACK')
    await sleep(500)
  }
  return f.wait('room bar', roomBar)
}

async function room(f, name) {
  const ns = await backToRooms(f)
  const tab = roomTab(ns, name)
  if (tab) return phone.tap(tab)
  phone.tap(anchor(ns))
  await f.tap(
    `${name} in the room fan`,
    (now) => now.filter((n) => n.text === name).sort((a, b) => b.y - a.y)[0]
  )
}

const ACTIONS = () => [L.watchButton, L.resultSave, L.inLibrary, 'Saving…']

// A Find result card that still offers Save, with its title and duration; null when none is on screen.
// The card spans from the action row of the card above to its own Save; its title sits right of the thumbnail.
function unsavedCard(ns) {
  for (const save of ns.filter((n) => n.text === L.resultSave)) {
    const above = ns.filter((n) => ACTIONS().includes(n.text) && n.b < save.t - 40)
    const top = Math.max(0, save.t - 520, ...above.map((n) => n.b))
    const inCard = ns.filter((n) => n.t > top && n.b <= save.t + 10)
    const clock = ns.find(
      (n) => /^\d{1,2}(:\d{2}){1,2}$/.test(n.text) && n.x < save.l && Math.abs(n.y - save.y) < 120
    )
    const seconds = clock ? clock.text.split(':').reduce((acc, v) => acc * 60 + Number(v), 0) : 0
    const title = inCard
      .filter((n) => n.text.length > 5 && n.l >= (clock ? clock.r - 10 : 300))
      .filter((n) => !sizeText.test(n.text) && ![...ACTIONS(), 'YouTube'].includes(n.text))
      .sort((a, b) => a.t - b.t)[0]
    if (title && clock && seconds <= MAX_VIDEO_S) return { node: title, title: title.text, seconds }
  }
  return null
}

const onVideoPage = (ns) => is(L.saveAudio)(ns) && ns.find((n) => n.text === L.watchButton) && ns
const onCandidatePage = (ctx) => (ns) =>
  onVideoPage(ns) && ns.some(sameTitle(ctx.candidate.title)) && ns
const searchField = (ns) => ns.find((n) => n.cls === 'android.widget.EditText')

// The Find room keeps pages opened from it; BACK out of them to its search field and result list.
async function findResults(f) {
  await room(f, L.find)
  for (let i = 0; i < 4; i++) {
    const ns = phone.nodes()
    if (searchField(ns) || roomBar(ns)) break
    phone.key('KEYCODE_BACK')
    await sleep(600)
  }
  await phone.hideKeyboard()
}

// Opens the chosen video's page: it may already show, sit a BACK or two away, or need a tap on its Find result.
async function openCandidate(f, ctx) {
  if (!ctx.candidate)
    throw new Error('No video was chosen: find_search or external_video_play failed first.')
  for (let i = 0; i < 3; i++) {
    const ns = phone.nodes()
    if (onCandidatePage(ctx)(ns)) return ns
    if (ns.length && roomBar(ns)) break
    phone.key('KEYCODE_BACK')
    await sleep(600)
  }
  await findResults(f)
  const result = await f.scrollFor(`"${ctx.candidate.title}" in Find`, (ns) =>
    ns.find(
      (n) =>
        sameTitle(ctx.candidate.title)(n) &&
        ns.some((w) => w.text === L.watchButton && w.t > n.t && w.t - n.t < 400)
    )
  )
  phone.tap(result)
  return f.wait('the video page', onCandidatePage(ctx))
}

const trackRow = (title) => (ns) => {
  const row = ns.find(sameTitle(title))
  const size = row && ns.find((n) => sizeText.test(n.text) && n.t >= row.t && n.t - row.t < 220)
  return size ? { row, detail: size.text } : null
}

// A Watch list row (not the all-caps hero) for `title` with "Saved on device" under it.
const savedClip = (title) => (ns) => {
  const tile = ns
    .filter(sameTitle(title))
    .sort(
      (a, b) => Number(a.text === a.text.toUpperCase()) - Number(b.text === b.text.toUpperCase())
    )[0]
  const saved =
    tile && ns.find((n) => n.text.includes(L.savedOnDevice) && n.t >= tile.t && n.t - tile.t < 320)
  return saved ? { tile, note: saved.text } : null
}

async function listenTracks(f) {
  await room(f, L.listen)
  await f.tap('Tracks tab', is(L.listenTracks))
}

async function watchClips(f) {
  await room(f, L.watch)
  await f.tap('Clips tab', is(L.watchClips))
}

// ---------- Flows ----------

async function launch(f) {
  phone.shell(`am force-stop ${opts.pkg}; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard`)
  const totalTimeMs = phone.launch()
  await f.wait('room bar after launch', roomBar)
  return { amStartTotalTimeMs: totalTimeMs }
}

async function watchHome(f) {
  await room(f, L.watch)
  const tabs = [L.watchAll, L.watchMovies, L.watchCreators]
  await f.wait(
    `Watch header and tabs ${tabs.join(', ')}`,
    (ns) =>
      ns.find((n) => n.text === L.watch && n.y < screenH(ns) * 0.15) && tabs.every((t) => is(t)(ns))
  )
  return { tabs }
}

async function findSearch(f, ctx) {
  await findResults(f)
  const field = await f.wait('search field', searchField)
  phone.tap(field)
  const clear = is('Clear search')(phone.nodes())
  if (clear) phone.tap(clear)
  else phone.key(`KEYCODE_MOVE_END ${'KEYCODE_DEL '.repeat(field.text.length + 2)}`)
  // Find searches as you type (debounced); a hardware Enter is not needed and can open the top result.
  const query = ctx.query.replace(/[^\w ]/g, '')
  phone.shell(`input text '${query.replace(/ /g, '%s')}'`)
  const typed = await f.wait('the query in the field', (ns) =>
    ns.find((n) => n.cls === 'android.widget.EditText' && norm(n.text) === norm(query))
  )
  // The All scope lists library matches first and pushes the web results down; the Videos pill shows only those.
  const videos = await f.tap('Videos scope pill with a count', has(/^Videos · \d+$/))
  await phone.hideKeyboard()
  const cards = await f.wait('two YouTube result cards', (ns) => {
    const n = ns.filter((x) => x.text === 'YouTube').length
    return n >= 2 && n
  })
  return { query: typed.text, videos: videos.text || videos.desc, youtubeCardsOnScreen: cards }
}

async function externalVideoPlay(f, ctx) {
  await phone.hideKeyboard()
  await f.wait('Find results', has(/^Videos( \(\d+\)| · \d+)$/))
  const card = await f.scrollFor(
    `a result card with ${L.resultSave} (at most ${MAX_VIDEO_S} s)`,
    unsavedCard,
    8
  )
  ctx.candidate = { title: card.title, seconds: card.seconds }
  phone.tap(card.node)
  await f.wait('the video page', onVideoPage)
  await f.tap(`${L.watchButton} button`, (ns) => ns.find((n) => n.text === L.watchButton))
  const playing = await f.playsFor('the video playing 3 s', titleHint(card.title))
  return { video: ctx.candidate, playing }
}

async function saveVideo(f, ctx) {
  phone.key('KEYCODE_MEDIA_PAUSE')
  const ns = await openCandidate(f, ctx)
  if (!is(L.saveVideo)(ns))
    throw new Error(`No "${L.saveVideo}" on the page before the tap; already saved?`)
  phone.tap(is(L.saveVideo)(ns))
  const label = await f.wait(`"${L.inLibrary}"`, is(L.inLibrary))
  return { label: label.text }
}

async function saveAudio(f, ctx) {
  await openCandidate(f, ctx)
  await f.tap(L.saveAudio, is(L.saveAudio))
  await listenTracks(f)
  const track = await f.wait(
    `"${ctx.candidate.title}" in Listen > Tracks with a size`,
    trackRow(ctx.candidate.title)
  )
  return { track: track.row.text, detail: track.detail }
}

async function listenPlayback(f) {
  phone.key('KEYCODE_MEDIA_PAUSE')
  await room(f, L.listen)
  await f.tap(`${L.listenForYou} tab`, is(L.listenForYou))
  await f.wait(L.quickPicks, is(L.quickPicks))
  const row = await f.scrollFor('a Quick Picks row', quickPickRow, 3)
  phone.tap(row)
  const playing = await f.playsFor('the track playing 3 s', titleHint(row.text))
  return { track: row.text, playing }
}

// The title of the first Quick Picks row: a row has its title and artist left of a like button.
function quickPickRow(ns) {
  const header = is(L.quickPicks)(ns)
  const below = (n) => !header || n.t > header.b
  const hearts = ns
    .filter((n) => /^(Like song|Remove from Liked Songs)$/.test(n.desc) && below(n))
    .sort((a, b) => a.t - b.t)
  for (const heart of hearts) {
    const title = ns
      .filter((n) => n.text && n.text !== 'Play all' && below(n) && n.r <= heart.l)
      .filter((n) => Math.abs(n.y - heart.y) < 70 && n.t <= heart.y)
      .sort((a, b) => a.t - b.t)[0]
    if (title) return title
  }
  return null
}

async function offlinePlayback(f, ctx) {
  if (!ctx.candidate) throw new Error('No saved video: an earlier save flow failed.')
  const { title } = ctx.candidate
  phone.key('KEYCODE_MEDIA_PAUSE')
  await watchClips(f)
  const clip = await f.wait(`"${title}" ${L.savedOnDevice} in Watch > Clips`, savedClip(title))
  const ev = { videoNote: clip.note }
  try {
    ev.networkOff = phone.setNetworking(false)
    if (ev.networkOff !== 'false')
      throw new Error(`Networking read back "${ev.networkOff}", not false`)
    phone.tap(clip.tile)
    // The row opens its detail screen (tap Play there) or starts the player at once.
    const next = await f.wait('Play on the saved video, or its player', (ns) =>
      ns.find(
        (n) =>
          /^(Play|Continue|Resume)$/.test(n.text) ||
          ['player.surface', 'player.pause', 'videoMiniPlayer'].includes(n.res)
      )
    )
    if (next.text) phone.tap(next)
    ev.video = await f.playsFor('the saved video playing 3 s offline', titleHint(title))
    phone.key('KEYCODE_MEDIA_PAUSE')
    await listenTracks(f)
    const track = await f.wait(`"${title}" in Listen > Tracks`, trackRow(title))
    phone.tap(track.row)
    ev.audio = await f.playsFor('the saved track playing 3 s offline', titleHint(title))
  } finally {
    ev.networkRestored = phone.setNetworking(true)
    ctx.network.afterOffline = ev.networkRestored
  }
  if (ev.networkRestored !== 'true')
    throw new Error(`Networking read back "${ev.networkRestored}" after restore`)
  return ev
}

async function clearCache(f, ctx) {
  if (!ctx.candidate) throw new Error('No saved items to keep: an earlier save flow failed.')
  const { title } = ctx.candidate
  phone.key('KEYCODE_MEDIA_PAUSE')
  await backToRooms(f)
  await f.tap('utilities button', (ns) =>
    ns.find((n) => n.res === 'nav.menu' || n.desc === 'Open node and settings')
  )
  await f.tap(
    `${L.settings} utility`,
    (now) => now.filter((n) => n.text === L.settings).sort((a, b) => b.y - a.y)[0]
  )
  // Settings opens on its Streaming workspace; storage lives under Media.
  await f.tap(`${L.settingsMedia} workspace tab`, (now) =>
    now.find((n) => n.text === L.settingsMedia && n.y < screenH(now) * 0.3)
  )
  const button = await f.scrollFor(L.clearCache, is(L.clearCache), 10)
  phone.tap(button)
  const notice = await f.wait(
    'the cache-cleared notice',
    has(/Freed .+ on device|Cleared .+ from cache|Storage cache compacted/)
  )
  await listenTracks(f)
  const track = await f.wait(`"${title}" still in Listen > Tracks`, trackRow(title))
  await watchClips(f)
  const clip = await f.wait(`"${title}" still ${L.savedOnDevice}`, savedClip(title))
  return { notice: notice.text || notice.desc, track: track.detail, video: clip.note }
}

async function flipFollow(f, from, to) {
  await f.tap(`${from} button`, (ns) => ns.find((n) => n.text === from))
  await f.wait(`${to} after the tap`, (ns) => ns.find((n) => n.text === to))
}

async function followUnfollow(f, ctx) {
  phone.key('KEYCODE_MEDIA_PAUSE')
  let ns = await openCandidate(f, ctx)
  const btn = await f.scrollFor(
    'Follow button',
    (now) => now.find((n) => [L.follow, L.following].includes(n.text)),
    3
  )
  ns = phone.nodes()
  const creator = ns
    .filter(
      (n) => n.text && Math.abs(n.y - btn.y) < 90 && n.r < btn.l && !/subscribers|^\w$/.test(n.text)
    )
    .sort((a, b) => a.t - b.t)[0]?.text
  if (!creator) throw new Error('No creator name beside the Follow button')
  const start = btn.text
  const other = start === L.follow ? L.following : L.follow
  await flipFollow(f, start, other)
  const followedNow = other === L.following
  await room(f, L.watch)
  await f.tap('Creators tab', is(L.watchCreators))
  const listed = await f.wait(
    `"${creator}" ${followedNow ? 'listed' : 'gone'} in Watch > Creators`,
    (now) => (now.some((n) => n.text === creator) === followedNow ? now : null)
  )
  phone.shot(join(OUT, `${ctx.index}-follow_unfollow-creators.png`))
  await openCandidate(f, ctx)
  await f.scrollFor('Follow button again', (now) => now.find((n) => n.text === other), 3)
  await flipFollow(f, other, start)
  return {
    creator,
    start,
    flippedTo: other,
    creatorsTab: listed && (followedNow ? 'listed' : 'absent'),
    restored: start
  }
}

async function crashBuffer() {
  const lines = phone
    .adb(['logcat', '-d', '-b', 'crash'])
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('---------'))
  if (lines.length)
    throw new Error(`Crash buffer has ${lines.length} lines: ${lines.slice(0, 3).join(' | ')}`)
  return { lines: 0 }
}

const FLOWS = [
  ['launch', 40, launch],
  ['watch_home', 30, watchHome],
  ['find_search', 50, findSearch],
  ['external_video_play', 80, externalVideoPlay],
  ['save_video', 60, saveVideo],
  ['save_audio', 150, saveAudio],
  ['listen_playback', 60, listenPlayback],
  ['offline_playback', 210, offlinePlayback],
  ['clear_cache', 90, clearCache],
  ['follow_unfollow', 120, followUnfollow],
  ['crash_buffer', 10, crashBuffer]
]

// ---------- Run ----------

const selected = opts.only ? opts.only.split(',').map((s) => s.trim()) : FLOWS.map(([name]) => name)
const unknown = selected.filter((s) => !FLOWS.some(([name]) => name === s))
if (unknown.length) throw new Error(`Unknown flow: ${unknown.join(', ')}`)

const started = Date.now()
const deadline = started + RUN_LIMIT_MS
const ctx = { query: opts.query, candidate: null, network: {}, index: '' }
const results = {
  started: new Date(started).toISOString(),
  device,
  pkg: opts.pkg,
  appVersion:
    (phone.shell(`dumpsys package ${opts.pkg}`).match(/versionName=(\S+)/) || [])[1] || '',
  labels: Object.fromEntries(Object.entries(L).filter(([k, v]) => LABELS[k] !== v)),
  flows: []
}
const restore = () => {
  try {
    ctx.network.atEnd = phone.setNetworking(true)
    if (!ctx.network.chain3AtStart) phone.disableChain3()
  } catch (err) {
    ctx.network.atEnd = `restore failed: ${err.message}`
  }
}
process.once('SIGINT', () => {
  restore()
  console.error(`Interrupted; app networking now ${ctx.network.atEnd}`)
  process.exit(130)
})

try {
  ctx.network.chain3AtStart = phone.chain3Enabled()
  ctx.network.atStart = phone.setNetworking(true)
  phone.adb(['logcat', '-b', 'crash', '-c'])
  for (const [i, [name, limitS, body]] of FLOWS.entries()) {
    if (!selected.includes(name)) continue
    ctx.index = String(i + 1).padStart(2, '0')
    const f = new Flow(phone, name, limitS, deadline)
    const t0 = Date.now()
    const entry = { name, limitS }
    try {
      entry.evidence = await body(f, ctx)
      entry.result = 'PASS'
    } catch (err) {
      entry.result = 'FAIL'
      entry.error = err.message
      entry.screen = phone
        .nodes()
        .map((n) => n.text || n.desc)
        .filter(Boolean)
        .slice(0, 30)
    }
    entry.seconds = Math.round((Date.now() - t0) / 100) / 10
    entry.shot = phone.shot(
      join(OUT, `${ctx.index}-${name}${entry.result === 'FAIL' ? '-FAIL' : ''}.png`)
    )
    results.flows.push(entry)
    console.log(
      `${entry.result}  ${name}  ${entry.seconds} s${entry.error ? `  ${entry.error}` : ''}`
    )
  }
} finally {
  phone.key('KEYCODE_MEDIA_PAUSE')
  restore()
}

results.network = ctx.network
results.totalSeconds = Math.round((Date.now() - started) / 100) / 10
results.passed = results.flows.every((e) => e.result === 'PASS') && ctx.network.atEnd === 'true'
results.finished = new Date().toISOString()
writeFileSync(join(OUT, 'results.json'), JSON.stringify(results, null, 2) + '\n')

console.log(`\n${'flow'.padEnd(22)}result  seconds`)
for (const e of results.flows) console.log(`${e.name.padEnd(22)}${e.result.padEnd(8)}${e.seconds}`)
console.log(`${'total'.padEnd(22)}${results.passed ? 'PASS' : 'FAIL'}    ${results.totalSeconds}`)
console.log(`app networking at end: ${ctx.network.atEnd}`)
console.log(`screenshots and results.json: ${OUT}`)
process.exitCode = results.passed ? 0 : 1
