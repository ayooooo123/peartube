// Comprehensive end-to-end functional & visual-layout test suite for PearTube Android.
// Runs against the isolated `-Ppeartube.e2e` debug APK (`com.peartube.app.dev.firstrun`)
// on a connected phone, captures 15 screenshots across every room and flow, and enforces
// real playback, persistence, latency, and layout-overlap invariants.
//
//   node android/e2e-full-app.mjs --serial <adb serial> [--apk path] [--out dir]
// Put aapt from the SDK build-tools on PATH; the script refuses any other APK before it touches the device.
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
// Check the APK offline before any device or file operation: only the isolated debug package may be installed and removed.
const badging = execFileSync('aapt', ['dump', 'badging', opts.apk], { encoding: 'utf8' })
const apkIds = [...badging.matchAll(/^package: name='([^']+)'/gm)].map(m => m[1])
if (apkIds.length !== 1 || apkIds[0] !== pkg || !/^application-debuggable$/m.test(badging)) {
  throw new Error(`Refusing ${opts.apk}: expected one debuggable ${pkg} package, found ${apkIds.join(', ') || 'none'}. Build it with -Ppeartube.e2e`)
}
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

// Start the test package's own launcher activity. Never use monkey: it re-enables system auto-rotate.
function launchApp () {
  const resolved = shell(`cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${pkg}`)
  const component = resolved.trim().split('\n').at(-1).trim()
  if (!component.startsWith(`${pkg}/`) || !/^[\w.]+\/[\w.$]+$/.test(component)) {
    throw new Error(`Refusing to launch: the launcher activity of ${pkg} resolved to ${JSON.stringify(component)}`)
  }
  const started = shell(`am start -W -n ${component}`)
  if (/^Error/m.test(started)) throw new Error(`am start failed for ${component}: ${started.trim()}`)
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
  const npNodes = nodes()
  const artStage = byDesc('Artwork stage')(npNodes)
  const scrubber = byDesc('Playback scrubber')(npNodes)
  checks.nowPlayingLockedStage = Boolean(artStage && Math.abs(artStage.w - artStage.h) <= 6 && artStage.w >= 400)
  checks.signalWeaveScrubber = Boolean(scrubber && scrubber.h >= 90 && scrubber.w >= 500)
  if (!checks.nowPlayingLockedStage) {
    layoutIssues.push(`Now Playing Artwork stage not locked square: ${artStage ? `${artStage.w}x${artStage.h}` : 'missing'}`)
  }
  if (!checks.signalWeaveScrubber) {
    layoutIssues.push(`Signal-Weave Scrubber missing or undersized: ${scrubber ? `${scrubber.w}x${scrubber.h}` : 'missing'}`)
  }
  shot('04-now-playing.png')

  // Verify Overcast Seek-Undo Pill: seek >15s forward on Signal-Weave Scrubber -> "Jump back to ..." appears and snaps back
  if (scrubber) {
    const targetX = Math.round(scrubber.l + scrubber.w * 0.55)
    shell(`input tap ${targetX} ${scrubber.y}`)
    const undoSeek = await waitFor('Overcast Seek-Undo pill', ns =>
      ns.find(n => /^Jump back to \d+:\d{2}$/.test(n.text) || /^Jump back to \d+:\d{2}$/.test(n.desc)), 6_000)
    checks.seekUndoPill = Boolean(undoSeek)
    if (undoSeek) {
      tap(undoSeek)
      await sleep(500)
    }
  } else {
    checks.seekUndoPill = false
  }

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
  const truthLine = byDesc('Provenance details')(albNodes)
  if (truthLine && truthLine.h >= 90) {
    tap(truthLine)
    await waitFor('3-row Provenance Bottom Sheet', ns =>
      byText('Origin')(ns) && byText('Storage')(ns) && byText('Fit & Source')(ns), 8_000)
    checks.provenanceTruthLineAndSheet = true
    shell('input keyevent KEYCODE_BACK')
    await waitFor('Album after closing Provenance sheet', byText('Save'), 8_000)
  } else {
    checks.provenanceTruthLineAndSheet = false
    layoutIssues.push(`Calm Provenance Truth Line missing or <44dp: ${truthLine ? `${truthLine.w}x${truthLine.h}` : 'missing'}`)
  }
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

  // 9b. Live Rumble creator regression check: searching "nick fuentes" must always surface Nicholas J. Fuentes under Creators
  const clearBtn = byDesc('Clear')(nodes()) || byDesc('Clear search')(nodes())
  if (clearBtn) {
    tap(clearBtn)
    await sleep(300)
  } else {
    const sb2 = nodes().find(n => n.cls === 'android.widget.EditText')
    if (sb2) {
      tap(sb2)
      shell('input keyevent KEYCODE_MOVE_END')
      for (let i = 0; i < 12; i++) shell('input keyevent KEYCODE_DEL')
    }
  }
  const sbCreator = await waitFor('Search field for creator test', ns => ns.find(n => n.cls === 'android.widget.EditText'), 8_000)
  tap(sbCreator)
  shell("input text 'nick%sfuentes'")
  shell('input keyevent KEYCODE_ENTER')
  // Wait for Browse/Creators results to settle, then scroll the scope pills row left to tap Creators
  await waitFor('Search results for nick fuentes', ns =>
    ns.some(n => /Nicholas J\. Fuentes|Nick Fuentes/i.test(n.text) && n.y > 420), 25_000)
  let creatorsTab = nodes().find(n => /^Creators(?:\s*·\s*\d+)?$/.test(n.text) && n.y < 600)
  if (!creatorsTab) {
    const scopePill = nodes().find(n => /^Videos|^Music|^Movies/.test(n.text) && n.y < 600)
    const pillY = scopePill ? scopePill.y : 460
    shell(`input swipe 940 ${pillY} 140 ${pillY} 260`)
    creatorsTab = await waitFor('Creators scope tab after scrolling pills', ns =>
      ns.find(n => /^Creators(?:\s*·\s*\d+)?$/.test(n.text) && n.y < 600), 15_000)
  }
  tap(creatorsTab)
  const nickCreator = await waitFor('Nicholas J. Fuentes in Creators tab', ns =>
    ns.find(n => /Nicholas J\. Fuentes|nickjfuentes/i.test(n.text) && n.y > 320), 25_000)
  checks.nickFuentesCreatorSearch = Boolean(nickCreator)
  await sleep(500)
  shot('11b-creators-nick-fuentes.png')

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
  // Verify LAN Chromecast discovery surfaces real LAN Chromecast devices inside the Cast dialog
  const ccDevice = await waitFor('LAN Chromecast device in Cast dialog', ns =>
    ns.find(n => /1080p H\.264|2160p|192\.168\.|10\.0\./i.test(n.text) && !/Chromecast & Google Cast|No Chromecasts|Searching|Cast to TV/i.test(n.text)), 6_000).catch(() => null)
  checks.chromecastLanFound = Boolean(ccDevice)
  if (ccDevice) result.chromecastFoundName = ccDevice.text
  await sleep(400)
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

  // 11. Quasimodal long-press tab menu (Prototype 1) + 1-tap MiniPlayer close button + Cold restart persistence
  tap(await waitFor('Home tab', ns => byText('Home')(ns.filter(n => n.y > bottomNavTop - 40)), 8_000))
  await waitFor('Home before restart', byText('Quick Picks'), 10_000)

  // Verify quasimodal long-press on Listen tab opens quick menu and jumps to Liked Songs
  const listenTab = byText('Listen')(nodes().filter(n => n.y > bottomNavTop - 40))
  if (listenTab) {
    shell(`input swipe ${listenTab.x} ${listenTab.y} ${listenTab.x} ${listenTab.y} 700`)
    const quickMenuLiked = await waitFor('Tab long-press quick menu (Liked Songs)', ns =>
      ns.find(n => n.text === 'Liked Songs' && n.y > 1200) && byText('Add music')(ns), 6_000)
    checks.tabLongPressMenu = Boolean(quickMenuLiked)
    if (quickMenuLiked) {
      const likedItem = nodes().find(n => n.text === 'Liked Songs' && n.y > 1200)
      if (likedItem) {
        tap(likedItem)
        await waitFor('LikedSongsScreen via tab long-press', ns => byDesc('Back')(ns) && byText('Liked Songs')(ns), 8_000)
        tap(byDesc('Back')(nodes()))
        await waitFor('Home after tab menu jump', byText('Quick Picks'), 8_000)
      }
    }
  } else {
    checks.tabLongPressMenu = false
  }

  // Verify 1-tap MiniPlayer close/dismiss button cleanly closes the mini music player
  const closeMini = await waitFor('MiniPlayer dismiss button', byDesc('Dismiss mini player'), 8_000)
  tap(closeMini)
  await waitFor('MiniPlayer dismissed cleanly', ns => !byDesc('Dismiss mini player')(ns) && !ns.some(n => (n.desc === 'Pause' || n.desc === 'Play') && n.y > 1650 && n.y < bottomNavTop), 8_000)
  checks.miniPlayerCloseButton = true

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
  'dedicatedLikedScreen', 'miniPlayerActive', 'audioClockAdvanced',
  'nowPlayingLockedStage', 'signalWeaveScrubber', 'seekUndoPill', 'upNextTab',
  'externalAlbumDetail', 'crossSourceHeartSynced', 'provenanceTruthLineAndSheet', 'externalArtistDetail',
  'watchRoom', 'cinemaDetail', 'listenRoom', 'listenSubTabs', 'findSearch', 'noBogusDidYouMean',
  'nickFuentesCreatorSearch', 'menuOverlay', 'castDialogFast', 'chromecastLanFound',
  'settingsScreen', 'tabLongPressMenu', 'miniPlayerCloseButton', 'persistedAcrossRestart'
]
result.passed = !result.error && layoutIssues.length === 0 && required.every(k => checks[k] === true)
result.finished = new Date().toISOString()
fs.writeFileSync(path.join(opts.out, 'result.json'), JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify(result, null, 2))
process.exitCode = result.passed ? 0 : 1
