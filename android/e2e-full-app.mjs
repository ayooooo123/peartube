// Comprehensive end-to-end functional & visual-layout test suite for PearTube Android.
// Runs against the isolated `-Ppeartube.e2e` debug APK (`com.peartube.app.dev.firstrun`)
// on a connected phone, captures 15 screenshots across every room and flow, and enforces
// real playback, persistence, latency, and layout-overlap invariants.
//
//   node android/e2e-full-app.mjs --serial <adb serial> [--apk path] [--out dir]
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const here = path.dirname(fileURLToPath(import.meta.url))
const { values: opts } = parseArgs({
  options: {
    serial: { type: 'string' },
    apk: { type: 'string', default: path.join(here, 'app/build/outputs/apk/debug/app-debug.apk') },
    out: { type: 'string', default: path.join(here, 'build/e2e-full-app') }
  }
})
if (!opts.serial) throw new Error('--serial is required')

const pkg = 'com.peartube.app.dev.firstrun'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const adb = (...args) => execFileSync('adb', ['-s', opts.serial, ...args], { encoding: 'utf8', maxBuffer: 64 << 20 })
const shell = cmd => adb('shell', cmd)

fs.rmSync(opts.out, { recursive: true, force: true })
fs.mkdirSync(opts.out, { recursive: true })

function shot (name) {
  const buf = execFileSync('adb', ['-s', opts.serial, 'exec-out', 'screencap', '-p'], { maxBuffer: 64 << 20 })
  fs.writeFileSync(path.join(opts.out, name), buf)
}

function nodes () {
  let xml = ''
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      shell('uiautomator dump /sdcard/pt_e2e_full.xml >/dev/null')
      xml = shell('cat /sdcard/pt_e2e_full.xml')
      if (xml.includes('<hierarchy')) break
    } catch (err) {
      if (attempt === 3) throw err
    }
  }
  const list = [...xml.matchAll(/<node [^>]*>/g)].map(([tag]) => {
    const attr = name => (tag.match(new RegExp(` ${name}="([^"]*)"`)) || [])[1]?.replace(/&amp;/g, '&').replace(/&quot;/g, '"') ?? ''
    const bounds = attr('bounds').match(/\d+/g)?.map(Number) || [0, 0, 0, 0]
    const [l, t, r, b] = bounds
    return {
      text: attr('text'),
      desc: attr('content-desc'),
      cls: attr('class'),
      pkg: attr('package'),
      l,
      t,
      r,
      b,
      x: (l + r) >> 1,
      y: (t + b) >> 1,
      w: r - l,
      h: b - t
    }
  })
  if (!list.some(n => n.pkg === pkg)) {
    throw new Error(`Expected ${pkg} in foreground; check phone screen`)
  }
  return list
}

async function waitFor (what, find, timeoutMs = 25_000, pollMs = 500) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const found = find(nodes())
    if (found) return found
    await sleep(pollMs)
  }
  throw new Error(`Timed out waiting for ${what}`)
}

const tap = node => shell(`input tap ${node.x} ${node.y}`)
const byText = text => ns => ns.find(n => n.text === text)
const byDesc = desc => ns => ns.find(n => n.desc === desc)
const byTextRegex = re => ns => ns.find(n => re.test(n.text))

function launchApp () {
  shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1`)
}

function seedOnboardingCompleted () {
  const payload = JSON.stringify({ room: 'Home', onboardingCompleted: true })
  shell(`run-as ${pkg} sh -c 'mkdir -p files && printf %s ${JSON.stringify(payload)} > files/ui-prefs.json'`)
}

function parseClockSeconds (text) {
  const m = /^(\d+):(\d{2})$/.exec(text.trim())
  return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

const checks = {}
const timings = {}
const layoutIssues = []
const result = {
  started: new Date().toISOString(),
  device: shell('getprop ro.product.model').trim(),
  checks,
  timings,
  layoutIssues
}
let installed = false

try {
  shell('input keyevent KEYCODE_WAKEUP')
  shell('wm dismiss-keyguard')
  if (shell(`pm list packages ${pkg}`).trim()) {
    adb('uninstall', pkg)
  }
  adb('install', opts.apk)
  installed = true
  seedOnboardingCompleted()
  launchApp()

  // 1. Home (All): Scope pills, Quick Grid, Quick Picks, layout bounds audit
  const homeStart = Date.now()
  await waitFor('Home scope pills', ns =>
    byText('All')(ns) && byText('Music')(ns) && byText('Liked')(ns) && byText('Watch')(ns), 30_000)
  await waitFor('Liked Songs pinned tile', byText('Liked Songs'), 15_000)
  const likeButtons = await waitFor('Quick Picks like buttons', ns => {
    const list = ns.filter(n => n.desc === 'Like song' && n.y > 400 && n.y < 1950)
    return list.length >= 2 ? list : null
  }, 30_000)
  timings.homeReadyMs = Date.now() - homeStart
  checks.homeLoaded = true

  const homeNodes = nodes()
  // Measure single uiautomator dump + wireless ADB roundtrip overhead so latency checks reflect UI responsiveness.
  const dumpProbeStart = Date.now()
  nodes()
  timings.adbDumpOverheadMs = Date.now() - dumpProbeStart
  const bottomHome = byText('Home')(homeNodes)
  const bottomNavTop = bottomHome ? bottomHome.t - 60 : 2100
  const smallHearts = likeButtons.filter(b => b.w < 90 || b.h < 90)
  if (smallHearts.length > 0) {
    layoutIssues.push(`Like song touch targets smaller than 90px: ${smallHearts.map(b => `${b.w}x${b.h}`).join(', ')}`)
  }
  checks.likeTargetsAccessible = smallHearts.length === 0
  await sleep(1200)
  shot('01-home-all.png')

  // 2. Verify Home stays clean (no duplicate Mood pills on Home — Mood Explorer lives in Listen)
  checks.homeCleanNoMoodDup = !byText('Jazz')(nodes())

  // 3. Star 2 songs + inline Liked Songs + Undo positioned cleanly above bottom nav
  const freshLikes = nodes().filter(n => n.desc === 'Like song' && n.y > 400 && n.y < 1950)
  const likeStart = Date.now()
  tap(freshLikes[0])
  await waitFor('Liked · 1', byText('Liked · 1'), 8_000)
  timings.firstLikeMs = Date.now() - likeStart
  checks.starFirstSong = true

  const secondLike = await waitFor('second Like button', ns => ns.find(n => n.desc === 'Like song' && n.y > freshLikes[0].y + 40), 8_000)
  tap(secondLike)
  await waitFor('Liked · 2', byText('Liked · 2'), 8_000)
  checks.starSecondSong = true

  tap(byText('Liked · 2')(nodes()))
  await waitFor('Inline Liked Songs', ns => byText('COLLECTION')(ns) && byText('Play')(ns) && byText('Shuffle')(ns), 10_000)
  checks.inlineLikedView = true

  const removeBtn = await waitFor('Remove from Liked Songs', byDesc('Remove from Liked Songs'), 8_000)
  tap(removeBtn)
  const undoBtn = await waitFor('Undo button', byText('Undo'), 6_000)
  if (undoBtn.b >= bottomNavTop) {
    layoutIssues.push(`Undo toast overlaps bottom nav (undo.b=${undoBtn.b} >= bottomNavTop=${bottomNavTop})`)
  }
  checks.undoAboveNav = undoBtn.b < bottomNavTop
  tap(undoBtn)
  await waitFor('Liked · 2 restored', byText('Liked · 2'), 6_000)
  checks.undoRestored = true

  // 4. Dedicated Screen.LikedSongs via Quick Grid
  tap(byText('All')(nodes()))
  tap(await waitFor('Liked Songs tile', byText('Liked Songs'), 8_000))
  await waitFor('Dedicated LikedSongsScreen', ns => byDesc('Back')(ns) && byText('Liked Songs')(ns), 10_000)
  await sleep(600)
  shot('02-liked-screen.png')
  checks.dedicatedLikedScreen = true
  tap(byDesc('Back')(nodes()))
  await waitFor('Home returned', byText('Quick Picks'), 10_000)

  // 5. Real audio playback from Quick Picks -> MiniPlayer -> Full Now Playing -> real clock advance -> Up Next
  const trackHeart = await waitFor('playable Quick Pick row', ns =>
    ns.find(n => (n.desc === 'Remove from Liked Songs' || n.desc === 'Like song') && n.y > 700 && n.y < 1950), 8_000)
  shell(`input tap ${Math.max(180, trackHeart.x - 360)} ${trackHeart.y}`)
  const miniPause = await waitFor('MiniPlayer Pause (real playback active)', ns =>
    ns.find(n => n.desc === 'Pause' && n.y > 1650 && n.y < bottomNavTop), 25_000)
  checks.miniPlayerActive = Boolean(miniPause)
  await sleep(800)
  shot('03-home-miniplayer.png')

  // Open Full Now Playing
  shell(`input tap 260 ${miniPause.y}`)
  await waitFor('Full Now Playing', ns => byText('Now Playing')(ns) && (byDesc('Remove from Liked Songs')(ns) || byDesc('Like song')(ns)), 10_000)
  // Verify no stream error and playback clock advances past 0:00
  const advancedClock = await waitFor('audio playback clock advancing past 0:00', ns => {
    if (ns.some(n => n.text.includes('not available'))) {
      throw new Error('Playback reported stream unavailable')
    }
    return ns.find(n => {
      const secs = parseClockSeconds(n.text)
      return secs !== null && secs >= 1 && n.x < 350
    })
  }, 15_000)
  checks.audioClockAdvanced = Boolean(advancedClock)
  shot('04-now-playing.png')

  // Check Up Next queue tab
  const upNextTab = await waitFor('Up Next tab', byTextRegex(/^Up Next \(\d+\)$/), 8_000)
  tap(upNextTab)
  await sleep(700)
  shot('05-up-next.png')
  checks.upNextTab = true

  tap(byDesc('Close player')(nodes()))
  await waitFor('Home after closing player', byText('Quick Picks'), 10_000)

  // 6. External Album Detail & External Artist Detail from Quick Grid
  const quickAlbum = await waitFor('album in Quick Grid', ns =>
    ns.find(n => (n.text === 'Kind of Blue' || n.text === 'OK Computer' || n.text === 'Discovery') && n.y < 1050), 10_000)
  const detailStart = Date.now()
  tap(quickAlbum)
  await waitFor('ExternalAlbumDetailScreen tracks', ns =>
    byDesc('Back')(ns) && byText('Play')(ns) && byText('Save')(ns) && ns.some(n => n.desc === 'Like song' || n.desc === 'Remove from Liked Songs'), 25_000)
  timings.externalAlbumLoadMs = Date.now() - detailStart
  checks.externalAlbumDetail = true
  // Verify cross-source heart sync: "So What" starred on Home shows liked even when YTM adds "(feat. ...)"
  const albNodes = nodes()
  checks.crossSourceHeartSynced = albNodes.some(n => n.desc === 'Remove from Liked Songs' && n.y < 1900)
  await sleep(700)
  shot('06-external-album.png')

  const artistLink = nodes().find(n => (n.text === 'Miles Davis' || n.text === 'Radiohead' || n.text === 'Daft Punk') && n.y < 1050)
  if (artistLink) {
    tap(artistLink)
    await waitFor('ExternalArtistDetailScreen', ns =>
      byDesc('Back')(ns) && byText('Lossless')(ns) && ns.some(n => n.text === 'Top Songs' || n.desc === 'Like song'), 25_000)
    checks.externalArtistDetail = true
    await sleep(700)
    shot('07-external-artist.png')
    tap(byDesc('Back')(nodes()))
    await waitFor('Back to album', byText('Save'), 10_000)
  } else {
    checks.externalArtistDetail = false
  }
  tap(byDesc('Back')(nodes()))
  await waitFor('Back to Home', byText('Quick Picks'), 10_000)

  // 7. Watch Room + Cinema Detail Sheet
  tap(byText('Watch')(nodes().filter(n => n.y > bottomNavTop - 40)))
  await waitFor('Watch room trending movies', ns => byText('Trending Movies')(ns) && byText('Movies')(ns), 20_000)
  await sleep(1000)
  shot('08-watch-room.png')
  checks.watchRoom = true

  const movieCard = await waitFor('Trending movie card', ns => {
    const header = byText('Trending Movies')(ns)
    if (!header) return null
    return ns.find(n => n.y > header.b + 40 && n.y < bottomNavTop - 160 && n.w >= 200 && n.h >= 250 && n.desc.length > 0)
  }, 10_000)
  tap(movieCard)
  await waitFor('Cinema detail sheet', ns =>
    ns.some(n => /Find sources|Watch|Play|Details|Overview|Cast/i.test(n.text)) && !byText('Trending Movies')(ns.filter(x => x.y < 600)), 15_000)
  await sleep(900)
  shot('09-cinema-detail.png')
  checks.cinemaDetail = true
  shell('input keyevent KEYCODE_BACK')
  await waitFor('Back to Watch room', byText('Trending Movies'), 10_000)

  // 8. Listen Room: full Music Hub (For You · Liked · Albums · Artists · Tracks + Mood Explorer)
  tap(byText('Listen')(nodes().filter(n => n.y > bottomNavTop - 40)))
  await waitFor('Listen Hub pills and Quick Picks', ns =>
    byText('For You')(ns) && byText('Albums')(ns) && byText('Artists')(ns) && byText('Tracks')(ns) && byText('Quick Picks')(ns), 15_000)
  await sleep(900)
  shot('10-listen-room.png')
  checks.listenRoom = true

  // Mood switching inside Listen Hub
  const jazzPill = await waitFor('Jazz mood pill in Listen', byText('Jazz'), 8_000)
  tap(jazzPill)
  await waitFor('Jazz mood picks in Listen', ns => ns.some(n => /Coltrane|Evans|Miles|Kamasi/i.test(n.text)), 15_000)
  checks.moodSwitchWorks = true
  tap(byText('Essential')(nodes()))
  await waitFor('Essential mood restored in Listen', ns => ns.some(n => /Radiohead|Daft Punk|Frank Ocean/i.test(n.text)), 15_000)

  // Verify Listen sub-tabs (Albums & Artists) work cleanly
  tap(byText('Albums')(nodes().filter(n => n.y < 520)))
  await waitFor('Listen Albums grid', ns => ns.some(n => /Kind of Blue|OK Computer|Discovery/i.test(n.text)), 10_000)
  tap(byText('Artists')(nodes().filter(n => n.y < 520)))
  await waitFor('Listen Artists grid', ns => ns.some(n => /Miles Davis|Radiohead|Daft Punk/i.test(n.text)), 10_000)
  checks.listenSubTabs = true
  tap(byText('For You')(nodes().filter(n => n.y < 520)))
  await waitFor('Listen For You restored', byText('Quick Picks'), 8_000)

  // 9. Find / Search Room
  tap(byText('Find')(nodes().filter(n => n.y > bottomNavTop - 40)))
  const searchBox = await waitFor('Search field', ns => ns.find(n => n.cls === 'android.widget.EditText'), 10_000)
  tap(searchBox)
  shell("input text 'Radiohead'")
  shell('input keyevent KEYCODE_ENTER')
  await waitFor('Search results for Radiohead', ns => ns.some(n => /Radiohead|OK Computer|In Rainbows/i.test(n.text) && n.y > 420), 20_000)
  await sleep(1000)
  const searchNodes = nodes()
  checks.noBogusDidYouMean = !searchNodes.some(n => n.text === 'Did you mean')
  shot('11-find-search.png')
  checks.findSearch = true

  // 10. Menu overlay + Instant Cast Dialog + Settings
  const menuBtn = await waitFor('Menu button', byDesc('Menu'), 10_000)
  tap(menuBtn)
  await waitFor('Menu overlay', ns => byText('TVs & Cast')(ns) && byText('Settings & Vault')(ns), 8_000)
  await sleep(400)
  shot('12-menu.png')
  checks.menuOverlay = true

  const castBtn = byText('TVs & Cast')(nodes())
  const castStart = Date.now()
  tap(castBtn)
  await waitFor('Cast dialog', ns => ns.some(n => /Cast to|TV|Searching|Chromecast|Nearby|Pair|Cancel|Close/i.test(n.text)), 8_000, 150)
  timings.castDialogWallMs = Date.now() - castStart
  timings.castDialogNetMs = Math.max(0, timings.castDialogWallMs - (timings.adbDumpOverheadMs || 0))
  checks.castDialogFast = timings.castDialogNetMs < 800
  await sleep(500)
  shot('13-cast-dialog.png')
  shell('input keyevent KEYCODE_BACK')
  await sleep(500)

  tap(await waitFor('Menu button for Settings', byDesc('Menu'), 8_000))
  tap(await waitFor('Settings & Vault menu item', byText('Settings & Vault'), 8_000))
  await waitFor('Settings screen', ns => ns.some(n => /Network|Storage|Cache|Engine|External|Vault/i.test(n.text)), 10_000)
  await sleep(600)
  shot('14-settings.png')
  checks.settingsScreen = true
  shell('input keyevent KEYCODE_BACK')
  await sleep(500)

  // 11. Cold restart persistence: Liked · 2 + Listen Again
  tap(await waitFor('Home tab', ns => byText('Home')(ns.filter(n => n.y > bottomNavTop - 40)), 8_000))
  await waitFor('Home before restart', byText('Quick Picks'), 10_000)
  shell(`am force-stop ${pkg}`)
  await sleep(1000)
  launchApp()
  await waitFor('Persisted Liked · 2 after cold restart', byText('Liked · 2'), 25_000)
  await waitFor('Persisted Listen Again after cold restart', byText('Listen Again'), 15_000)
  checks.persistedAcrossRestart = true
  await sleep(1000)
  shot('15-home-restarted.png')
} catch (err) {
  result.error = String(err?.stack || err)
  try {
    shot('error.png')
  } catch (shotErr) {
    result.shotError = String(shotErr)
  }
} finally {
  if (installed) {
    try {
      adb('uninstall', pkg)
    } catch (uninstallErr) {
      result.uninstallError = String(uninstallErr)
    }
  }
}

const required = [
  'homeLoaded', 'likeTargetsAccessible', 'homeCleanNoMoodDup', 'moodSwitchWorks',
  'starFirstSong', 'starSecondSong', 'inlineLikedView', 'undoAboveNav', 'undoRestored',
  'dedicatedLikedScreen', 'miniPlayerActive', 'audioClockAdvanced', 'upNextTab',
  'externalAlbumDetail', 'crossSourceHeartSynced', 'externalArtistDetail',
  'watchRoom', 'cinemaDetail', 'listenRoom', 'listenSubTabs', 'findSearch', 'noBogusDidYouMean',
  'menuOverlay', 'castDialogFast', 'settingsScreen', 'persistedAcrossRestart'
]
result.passed = !result.error && layoutIssues.length === 0 && required.every(k => checks[k] === true)
result.finished = new Date().toISOString()
fs.writeFileSync(path.join(opts.out, 'result.json'), JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify(result, null, 2))
process.exitCode = result.passed ? 0 : 1
