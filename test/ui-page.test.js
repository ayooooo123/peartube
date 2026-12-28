// The Rust relay's image builds its page from this repository's `src/ui.js` and nothing else of the app. The first
// stage of peartube-native's `relay.Dockerfile` copies exactly the paths in COPIED into an empty folder and runs
//   node -e "import('./src/ui.js').then(m => require('fs').writeFileSync('web/index.html', m.page))"
// there, with no `node_modules`. This test does the same. A page that needs one more file (a module beside
// `src/ui.js`, an npm package, a part read from disk) fails here, before it fails that image's build at a release:
// the import throws, or the page that comes out differs from the one this checkout serves.
// A path belongs in COPIED only once that Dockerfile copies it.
// Writes desktop/target/e2e/ui-page-result.json.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const COPIED = ['src/ui.js', 'src/search-rank.js', 'web/assets']
const sha256 = (text) => createHash('sha256').update(text).digest('hex')

test('the page renders from only the paths that the Rust relay image copies', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-page-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const path of COPIED) {
    assert.ok(
      existsSync(join(ROOT, path)),
      `${path}, which the relay image copies, exists in this checkout`
    )
    cpSync(join(ROOT, path), join(dir, path), { recursive: true })
  }

  const alone = (await import(pathToFileURL(join(dir, 'src/ui.js')).href)).page
  const whole = (await import('../src/ui.js')).page
  assert.equal(typeof alone, 'string', 'src/ui.js exports `page` as a string')
  assert.ok(
    alone.startsWith('<!doctype html>') && alone.trimEnd().endsWith('</html>'),
    'the page is one whole HTML document'
  )

  let at = 0
  while (at < whole.length && alone[at] === whole[at]) at++
  // prettier-ignore
  assert.equal(
    sha256(alone),
    sha256(whole),
    'the page built from ' + COPIED.join(' + ') + ' differs from this checkout\'s page at character ' + at +
      ': ' + JSON.stringify(alone.slice(at, at + 60)) + ' against ' + JSON.stringify(whole.slice(at, at + 60))
  )

  const out = join(ROOT, 'desktop/target/e2e')
  mkdirSync(out, { recursive: true })
  writeFileSync(
    join(out, 'ui-page-result.json'),
    JSON.stringify(
      {
        copied: COPIED,
        files: readdirSync(dir, { recursive: true }).length,
        pageBytes: Buffer.byteLength(alone),
        pageSha256: sha256(alone)
      },
      null,
      2
    ) + '\n'
  )
})

test('inline scripts parse cleanly and honor UI page invariants', async () => {
  const { page } = await import('../src/ui.js')

  const scripts = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => m[1])
    .filter((s) => s.trim())
  assert.ok(scripts.length >= 1, 'page contains at least one inline script')
  for (const [idx, code] of scripts.entries()) {
    assert.doesNotThrow(
      () => new Function(code),
      `inline script #${idx} must parse cleanly (watch for unescaped backticks or broken escapes in src/ui.js)`
    )
  }

  // Catch single-escaped regexes inside src/ui.js template literal (e.g. /\s+/ becoming /s+/).
  // prettier-ignore
  assert.ok(!/\/s\+\//.test(page), 'page must not contain /s+/ (single-escaped \\s+ inside src/ui.js template literal)')
  // prettier-ignore
  assert.ok(!/a\.bitsPerSample|a\.sampleRate/.test(page), 'audio tracks from src/resolution.js use a.depth and a.rate, not bitsPerSample/sampleRate')

  // Top bar replaces Sharing text button with the live Network pill.
  assert.ok(page.includes('id="netPill"'), 'top bar contains the live #netPill link')
  assert.ok(
    !/<nav[^>]*id="ownerNav"[\s\S]*?<\/nav>/i.exec(page)?.[0].includes('data-tab="sharing"'),
    '#ownerNav must not duplicate the Sharing link'
  )

  // Catch CSS containing-block and container-query traps that break layout.
  const topBase = page.match(/^\s*\.top\s*\{[^}]*\}/m)?.[0] || ''
  assert.ok(
    !topBase.includes('backdrop-filter'),
    'base .top rule must not set backdrop-filter (creates containing block for fixed bottom .rooms on narrow screens)'
  )
  const posterGen = page.match(/^\s*\.poster\.gen\s*\{[^}]*\}/m)?.[0] || ''
  assert.ok(
    !/\bcqi\b/.test(posterGen),
    '.poster.gen itself must not use cqi units (cqi resolves against ancestor container, causing grid overflow)'
  )

  // Every modal sheet dialog must carry a visible close control (design/unified-library.md §1.18).
  const sheets = [
    ...page.matchAll(/<dialog\b[^>]*class="[^"]*\bsheet\b[^"]*"[^>]*>([\s\S]*?)<\/dialog>/gi)
  ]
  assert.ok(sheets.length >= 1, 'page defines sheet dialogs')
  for (const [idx, m] of sheets.entries()) {
    assert.ok(m[1].includes('data-close'), `sheet dialog #${idx} must include a data-close control`)
  }

  // Work item A: top bar keeps the search field visible at middle widths, carries data-testid, and drops dead #findBtn.
  // prettier-ignore
  assert.ok(!/@media\s*\(max-width:\s*820px\)\s*\{[^}]*\.find-box\s*\{\s*display:\s*none/.test(page), 'middle widths (701–1099 px) must not collapse .find-box to display: none')
  assert.ok(
    page.includes('id="srcInput" data-testid="search.field"'),
    '#srcInput carries data-testid="search.field"'
  )
  assert.ok(!page.includes('id="findBtn"'), 'dead #findBtn markup removed')

  // Work item B: P2P statistics v1 ("Connections, not locations") ships alongside the existing Globe/Swarm/Flow views.
  assert.ok(
    page.includes('Connections, not locations'),
    'P2P statistics v1 panel includes the Connections, not locations header'
  )
  // prettier-ignore
  assert.ok(page.includes('id: \'p2pStats\'') && page.includes('id: \'p2pSpark\'') && page.includes('id: \'p2pMeter\''), 'P2P statistics v1 panel defines stats, speed sparkline, and give-and-take meter')
  assert.ok(
    page.includes('NET_VIEWS') && page.includes('mountNetCanvas') && page.includes('renderNetFlow'),
    'existing Globe/Swarm/Flow network views remain intact'
  )
})

test('Discover page preserves tested IDs and tucks follow form behind disclosure', async () => {
  const { page } = await import('../src/ui.js')
  // Work item C: Discover keeps all tested IDs while tucking #discFollowForm behind #discFollowToggle (no boxed .card.disc-bar).
  const discStart = page.indexOf('id="tab-discover"')
  const discEnd = page.indexOf('<!-- ==== A shelf', discStart)
  const discSection = discStart >= 0 && discEnd > discStart ? page.slice(discStart, discEnd) : ''
  assert.ok(
    discSection.includes('id="discFollowToggle"') &&
      discSection.includes('id="discFollowWrap" class="disc-follow-wrap" hidden'),
    'Discover tucks follow creator input behind a closed disclosure at rest'
  )
  assert.ok(
    !discSection.includes('card disc-bar'),
    'Discover omits the boxed .card.disc-bar wrapper'
  )
  for (const id of [
    'discAsk',
    'discFollowForm',
    'discFollowInput',
    'discTopics',
    'extBrowseMovies',
    'extBrowseSeries',
    'extBrowseList',
    'discShelves',
    'discArtists'
  ]) {
    assert.ok(discSection.includes(`id="${id}"`), `Discover preserves tested #${id}`)
  }
})

test('player includes interactive Up Next, Skip Intro/Credits, and auto-dismissing notifications', async () => {
  const { page } = await import('../src/ui.js')

  for (const id of [
    'pSkipPrompt',
    'pSkipActBtn',
    'pSkipDismissBtn',
    'pUpNext',
    'pUpNextText',
    'pUpNextPlayBtn',
    'pUpNextCancelBtn'
  ]) {
    assert.ok(page.includes(`id="${id}"`), `player markup defines #${id}`)
  }

  for (const token of [
    'function detectSkipIntro',
    'function detectSkipCredits',
    'function clearVideoQueue',
    'function startVideoAutoAdvance',
    'const sayTimers = new Map()',
    'function dismissToast'
  ]) {
    assert.ok(page.includes(token), `inline script defines ${token}`)
  }

  const scripts = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => m[1])
    .filter((s) => s.trim())
  const mainScript = scripts.find((s) => s.includes('function detectSkipIntro'))
  assert.ok(mainScript, 'found inline script containing skip helpers')

  const startIdx = mainScript.indexOf('const SKIP_INTRO_RE')
  const endIdx = mainScript.indexOf('function hideSkipPrompt')
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'skip helper block is contiguous')
  const skipBlock = mainScript.slice(startIdx, endIdx)
  const { detectSkipIntro, detectSkipCredits } = new Function(
    `${skipBlock}\nreturn { detectSkipIntro, detectSkipCredits }`
  )()

  // Chapter-based intro & recap detection
  const introChapters = [
    { title: 'Previously on', start: 0, end: 40 },
    { title: 'Opening Theme', start: 40, end: 130 }
  ]
  const recap = detectSkipIntro(15, 2400, introChapters, true)
  assert.equal(recap?.kind, 'recap')
  assert.equal(recap?.label, 'Skip Recap')
  assert.equal(recap?.targetSec, 40)

  const intro = detectSkipIntro(60, 2400, introChapters, true)
  assert.equal(intro?.kind, 'intro')
  assert.equal(intro?.label, 'Skip Intro')
  assert.equal(intro?.targetSec, 130)
  assert.equal(
    detectSkipIntro(129, 2400, introChapters, true),
    null,
    'intro hides within 1.5s of chapter end'
  )
  assert.equal(
    detectSkipIntro(140, 2400, introChapters, true),
    null,
    'does not trigger fallback when intro chapter exists'
  )

  // Time fallback for episodes without intro chapters
  const atStartIntro = detectSkipIntro(0, 2400, [], true)
  assert.equal(atStartIntro?.kind, 'intro')
  assert.equal(atStartIntro?.label, 'Skip Intro')
  assert.equal(atStartIntro?.targetSec, 85)
  const fallbackIntro = detectSkipIntro(20, 2400, [], true)
  assert.equal(fallbackIntro?.kind, 'intro')
  assert.equal(fallbackIntro?.label, 'Skip Intro')
  assert.equal(fallbackIntro?.targetSec, 105)
  assert.equal(
    detectSkipIntro(95, 2400, [], true),
    null,
    'intro fallback hides automatically once past 95s'
  )
  assert.equal(
    detectSkipIntro(20, 2400, [], false),
    null,
    'movies do not trigger episode intro fallback'
  )

  // Chapter-based and time-fallback credits / Next Episode detection
  const creditChapters = [{ title: 'End Credits', start: 2280, end: 2400 }]
  const chCredits = detectSkipCredits(2295, 2400, creditChapters, true, true, 'Show · S01E02')
  assert.equal(chCredits?.kind, 'credits')
  assert.equal(chCredits?.nextTitle, 'Show · S01E02')
  assert.equal(
    detectSkipCredits(2295, 2400, creditChapters, true, false, ''),
    null,
    'credits prompt requires hasNext'
  )

  const fbCredits = detectSkipCredits(2355, 2400, [], true, true, 'Show · S01E02')
  assert.equal(fbCredits?.kind, 'credits')
  assert.equal(fbCredits?.label, 'Next Episode')
  assert.equal(fbCredits?.nextTitle, 'Show · S01E02')

  const shortFbCredits = detectSkipCredits(280, 300, [], true, true, 'Short · S01E02')
  assert.equal(shortFbCredits?.kind, 'credits')
  assert.equal(
    detectSkipCredits(100, 2400, [], true, true, 'Show · S01E02'),
    null,
    'credits prompt inactive mid-episode'
  )
})

test('TV cast controls wire refined transport, track cycling, and resume timestamp forwarding', async () => {
  const { page } = await import(pathToFileURL(join(ROOT, 'src/ui.js')).href)
  assert.ok(
    page.includes('startPositionMs'),
    'castTo forwards current playback timestamp when casting from local player'
  )
  for (const fk of ['cast-back', 'cast-play', 'cast-fwd', 'cast-stop', 'cast-seek']) {
    assert.ok(page.includes(`'${fk}'`), `cast controls keep focus key ${fk}`)
  }
  assert.ok(page.includes('id="settingsBtn"'), 'top bar exposes visible Settings button')
  assert.ok(page.includes('CURATED_SHELVES'), 'Home and Watch include curated discovery shelves')
  assert.ok(
    page.includes('id="catTitleDlg"') && page.includes('id="shelfDlg"'),
    'curated shelf detail and See All dialogs exist'
  )
})
