import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const ANDROID_TV_DIR = join(process.cwd(), 'android/tv/src/main/kotlin/com/peartube/receiver')
const TVOS_APP_DIR = join(process.cwd(), 'tvos/App')
const IOS_APP_DIR = join(process.cwd(), 'ios/App')

function readKt(name) {
  return readFileSync(join(ANDROID_TV_DIR, name), 'utf8')
}

function readTvos(name) {
  return readFileSync(join(TVOS_APP_DIR, name), 'utf8')
}

function listFiles(dir, ext) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(ext))
    .sort()
    .map((name) => ({
      name,
      source: readFileSync(join(dir, name), 'utf8')
    }))
}

function extractBlock(source, marker, endMarker) {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `Missing marker: ${marker}`)
  const end = endMarker ? source.indexOf(endMarker, start + marker.length) : -1
  return source.slice(start, end < 0 ? source.length : end)
}

function findClosingParen(src, openIdx) {
  let depth = 0
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === '(') depth++
    else if (src[i] === ')') depth--
    if (depth === 0) return i + 1
  }
  return openIdx + 1
}

test('Android TV Theme defines borderless Modifier.tvPanel and wires TvTextField to TvFieldEdge', () => {
  const theme = readKt('TvTheme.kt')

  const tvPanelBlock = extractBlock(theme, 'fun Modifier.tvPanel(', 'fun Modifier.tvOpticalFrame(')
  assert.match(
    tvPanelBlock,
    /level:\s*Color\s*=\s*TvCardElevated/,
    'tvPanel must default to TvCardElevated'
  )
  assert.doesNotMatch(tvPanelBlock, /\.border\(/, 'tvPanel must not draw a resting border')

  const opticalBlock = extractBlock(
    theme,
    'fun Modifier.tvOpticalFrame(',
    'fun Modifier.ditheredCubicScrim('
  )
  assert.ok(opticalBlock.includes('TvArtEdge'), 'tvOpticalFrame must use TvArtEdge')
  assert.doesNotMatch(
    opticalBlock,
    /TvWhite\.copy/,
    'tvOpticalFrame must not use raw TvWhite.copy alpha'
  )

  const textFieldBlock = extractBlock(theme, 'fun TvTextField(', 'fun TvSwitchRow(')
  assert.ok(textFieldBlock.includes('TvFieldEdge'), 'TvTextField must use TvFieldEdge at rest')
  assert.ok(textFieldBlock.includes('TvPearl'), 'TvTextField must keep its TvPearl focus ring')
  assert.doesNotMatch(
    textFieldBlock,
    /\.border\([^)]*TvWhite\.copy/,
    'TvTextField must not use raw TvWhite.copy for its border'
  )

  const modalBlock = extractBlock(theme, 'fun TvModalOverlay(', 'fun TvBanner(')
  assert.ok(modalBlock.includes('TvCardElevated'), 'TvModalOverlay sheet must use TvCardElevated')
  assert.doesNotMatch(
    modalBlock,
    /\.border\(/,
    'TvModalOverlay scrimmed sheet must not draw a border'
  )
})

test('tvOS Theme exposes generated edge tokens, borderless tvPanel, tvFieldChrome, and keeps focus rings', () => {
  const theme = readTvos('TvTheme.swift')

  for (const token of [
    'static let divider = Color(tvHex: PTGeneratedTokens.dividerHex, alpha: PTGeneratedTokens.dividerAlpha)',
    'static let fieldEdge = Color(tvHex: PTGeneratedTokens.fieldEdgeHex)',
    'static let artEdge = Color(tvHex: PTGeneratedTokens.artEdgeHex, alpha: PTGeneratedTokens.artEdgeAlpha)',
    'static let floatEdge = Color(tvHex: PTGeneratedTokens.floatEdgeHex, alpha: PTGeneratedTokens.floatEdgeAlpha)',
    'static let overVideoEdge = Color(tvHex: PTGeneratedTokens.overVideoEdgeHex, alpha: PTGeneratedTokens.overVideoEdgeAlpha)'
  ]) {
    assert.ok(theme.includes(token), `TvTheme.swift must expose ${token}`)
  }

  const panelBlock = extractBlock(theme, 'func tvPanel(', 'func tvFieldChrome(')
  assert.match(
    panelBlock,
    /fill:\s*Color\s*=\s*TvColor\.raised/,
    'tvPanel must default to TvColor.raised'
  )
  assert.doesNotMatch(panelBlock, /strokeBorder|stroke\(/, 'tvPanel must not draw a resting stroke')

  const fieldBlock = extractBlock(theme, 'func tvFieldChrome(', '\n}')
  assert.ok(fieldBlock.includes('TvColor.fieldEdge'), 'tvFieldChrome must use TvColor.fieldEdge')

  const actionPill = extractBlock(
    theme,
    'struct TvActionPillButtonStyle',
    'struct TvChipButtonStyle'
  )
  assert.ok(
    actionPill.includes('isFocused ? 3'),
    'TvActionPillButtonStyle must keep its 3pt focus stroke'
  )
  assert.doesNotMatch(
    actionPill,
    /Color\.white\.opacity/,
    'TvActionPillButtonStyle must not draw raw white rest stroke'
  )

  const chipStyle = extractBlock(theme, 'struct TvChipButtonStyle', 'struct TvPlainCardButtonStyle')
  assert.ok(chipStyle.includes('isFocused ? 3'), 'TvChipButtonStyle must keep its 3pt focus stroke')
  assert.ok(
    chipStyle.includes('TvColor.brandRing'),
    'TvChipButtonStyle must keep TvColor.brandRing focus ring'
  )
  assert.doesNotMatch(
    chipStyle,
    /Color\.white\.opacity/,
    'TvChipButtonStyle must not draw raw white rest stroke'
  )
})

test('Android TV and tvOS have zero forbidden resting line or raw-white-alpha borders', () => {
  const ktForbidden =
    /\b(Line|TvLine|GlassBorder|FloatingDockBorder)\b|\b(Color\.White|TvWhite)\.copy|0[xX][0-9a-fA-F]{2}[fF]{6}\b/
  const ktViolations = []

  for (const { name, source } of listFiles(ANDROID_TV_DIR, '.kt')) {
    for (const match of source.matchAll(/(?:\.border|BorderStroke)\s*\(/g)) {
      const end = findClosingParen(source, match.index + match[0].length - 1)
      const callText = source.slice(match.index, end)
      if (!ktForbidden.test(callText)) continue
      const line = source.slice(0, match.index).split('\n').length
      ktViolations.push(`${name}:${line}: ${callText.replace(/\s+/g, ' ').slice(0, 120)}`)
    }
  }
  assert.deepEqual(
    ktViolations,
    [],
    `Found forbidden Android TV border calls:\n${ktViolations.join('\n')}`
  )

  const swiftForbidden =
    /\b(PTColor|TvColor)\.line\b|\.white\.opacity\(|hex:\s*0[xX][fF]{6}\s*,\s*alpha/
  const swiftViolations = []
  for (const [label, dir] of [
    ['ios/App', IOS_APP_DIR],
    ['tvos/App', TVOS_APP_DIR]
  ]) {
    for (const { name, source } of listFiles(dir, '.swift')) {
      for (const match of source.matchAll(/\.(?:strokeBorder|stroke|border)\s*\(/g)) {
        const end = findClosingParen(source, match.index + match[0].length - 1)
        const callText = source.slice(match.index, end)
        if (!swiftForbidden.test(callText)) continue
        const line = source.slice(0, match.index).split('\n').length
        swiftViolations.push(
          `${label}/${name}:${line}: ${callText.replace(/\s+/g, ' ').slice(0, 120)}`
        )
      }
    }
  }
  assert.deepEqual(
    swiftViolations,
    [],
    `Found forbidden Swift border strokes:\n${swiftViolations.join('\n')}`
  )

  if (spawnSync('ast-grep', ['--version'], { stdio: 'ignore' }).status === 0) {
    const ktScan = spawnSync(
      'ast-grep',
      ['scan', '--filter', 'kt-no-line-border', '--json', 'android/tv/'],
      {
        encoding: 'utf8'
      }
    )
    assert.equal(ktScan.status, 0, `ast-grep kt-no-line-border failed: ${ktScan.stderr}`)
    assert.deepEqual(
      JSON.parse(ktScan.stdout || '[]'),
      [],
      'ast-grep kt-no-line-border must have 0 hits in android/tv/'
    )

    const swiftScan = spawnSync(
      'ast-grep',
      ['scan', '--filter', 'swift-no-line-border', '--json', 'ios/', 'tvos/'],
      {
        encoding: 'utf8'
      }
    )
    assert.equal(swiftScan.status, 0, `ast-grep swift-no-line-border failed: ${swiftScan.stderr}`)
    assert.deepEqual(
      JSON.parse(swiftScan.stdout || '[]'),
      [],
      'ast-grep swift-no-line-border must have 0 hits in ios/ tvos/'
    )
  }
})

test('lint severities: swift-no-line-border and kt-no-line-border enforce error', () => {
  const swiftRule = readFileSync(
    join(process.cwd(), 'ast-grep/rules/swift-no-line-border.yml'),
    'utf8'
  )
  assert.match(
    swiftRule,
    /^severity:\s*error$/m,
    'swift-no-line-border.yml must enforce severity: error'
  )

  const ktRule = readFileSync(join(process.cwd(), 'ast-grep/rules/kt-no-line-border.yml'), 'utf8')
  assert.match(ktRule, /^severity:\s*error$/m, 'kt-no-line-border.yml must enforce severity: error')
})

test('D-pad focus layout-shift bugs are fixed on Android TV without dropping focus rings', () => {
  const cinemaKit = readKt('TvCinemaKit.kt')
  const circleAction = extractBlock(cinemaKit, 'fun TvCircleActionButton(', 'fun TvShelfHeader(')
  assert.doesNotMatch(
    circleAction,
    /padding\(\s*horizontal\s*=\s*if\s*\(\s*focused\s*\)/,
    'TvCircleActionButton must use constant horizontal padding across focus states'
  )
  assert.ok(
    circleAction.includes('TvBrandRing'),
    'TvCircleActionButton must keep its TvBrandRing focus ring'
  )

  const screens = readKt('TvScreens.kt')
  for (const [label, startMarker, endMarker, ringToken] of [
    [
      'TvRecentWatchCard',
      'private fun TvRecentWatchCard(',
      'private fun TvWatchHistorySeeAllCard(',
      'TvWhite'
    ],
    [
      'TvCinemaPosterCard',
      'private fun TvCinemaPosterCard(',
      'private fun TvWideResumeCard(',
      'TvWhite'
    ],
    [
      'TvWideResumeCard',
      'private fun TvWideResumeCard(',
      'private fun TvEpisodeBackdropCard(',
      'TvBrandRing'
    ],
    [
      'TvEpisodeBackdropCard',
      'private fun TvEpisodeBackdropCard(',
      'private fun TvCastRow(',
      'TvBrandRing'
    ]
  ]) {
    const block = extractBlock(screens, startMarker, endMarker)
    assert.doesNotMatch(
      block,
      /if\s*\(\s*focused\s*\)\s*\{[\s\S]{0,180}\.padding\(/,
      `${label} must not add focus-conditional inset padding that shrinks the poster`
    )
    assert.ok(block.includes(ringToken), `${label} must keep its explicit ${ringToken} focus ring`)
  }

  const extVideo = readKt('TvExternalVideoScreens.kt')
  const extCard = extractBlock(extVideo, 'fun TvExternalVideoCard(', 'fun TvCreatorChannelCard(')
  assert.doesNotMatch(
    extCard,
    /if\s*\(\s*focused\s*\)\s*\{[\s\S]{0,180}\.padding\(/,
    'TvExternalVideoCard must not add focus-conditional inset padding that shrinks the thumbnail'
  )
  assert.ok(
    extCard.includes('TvPearl'),
    'TvExternalVideoCard must keep its explicit TvPearl focus ring'
  )
})

test('explicit D-pad focus rings remain intact across Android TV and tvOS interactive primitives', () => {
  const ktTheme = readKt('TvTheme.kt')
  for (const [name, start, end, token] of [
    ['TvFocusButton', 'fun TvFocusButton(', 'fun TvFilterChip(', 'TvWhite'],
    ['TvFilterChip', 'fun TvFilterChip(', 'fun TvFocusableCard(', 'TvWhite'],
    ['TvFocusableCard', 'fun TvFocusableCard(', 'fun TvBadge(', 'TvPearl'],
    ['TvSwitchRow', 'fun TvSwitchRow(', 'fun TvSectionHeader(', 'TvPearl']
  ]) {
    const block = extractBlock(ktTheme, start, end)
    assert.ok(block.includes(token), `${name} must preserve its ${token} focus ring`)
    assert.ok(
      block.includes('Color.Transparent'),
      `${name} must drop its resting decorative border`
    )
  }

  const tvCinema = readTvos('TvCinemaComponents.swift')
  for (const [name, start, end] of [
    ['TvPosterCard', 'struct TvPosterCard:', 'struct TvRecentWatchCard:'],
    ['TvRecentWatchCard', 'struct TvRecentWatchCard:', 'struct TvSeeAllPosterCard:'],
    ['TvSeeAllPosterCard', 'struct TvSeeAllPosterCard:', 'struct TvWatchHistorySeeAllCard:'],
    ['TvWatchHistorySeeAllCard', 'struct TvWatchHistorySeeAllCard:', 'struct TvPositionCounter:']
  ]) {
    const block = extractBlock(tvCinema, start, end)
    assert.ok(
      block.includes('TvStroke.tvFocus'),
      `${name} must preserve its 4pt TvStroke.tvFocus focus ring`
    )
  }

  const tvMusic = readTvos('TvMusicPlayer.swift')
  const navPill = extractBlock(tvMusic, 'struct TvMusicTopNavPill:', 'struct TvMusicMiniDock:')
  assert.ok(navPill.includes('isFocused ? 2.5'), 'TvMusicTopNavPill must keep its 2.5pt focus ring')
  const miniDock = extractBlock(tvMusic, 'struct TvMusicMiniDock:', 'struct TvFullMusicPlayerView:')
  assert.ok(
    miniDock.includes('TvColor.floatEdge'),
    'TvMusicMiniDock must use TvColor.floatEdge hairline'
  )

  const tvPlayer = readTvos('TvPlayerView.swift')
  assert.ok(
    tvPlayer.includes('TvColor.overVideoEdge'),
    'TvPlayerView skip pill must use TvColor.overVideoEdge'
  )
})

test('Android TV buttons, chips, and modal subtitles avoid focus font-weight shifts and meet the 15.sp caption floor', () => {
  const ktTheme = readKt('TvTheme.kt')
  const focusBtn = extractBlock(ktTheme, 'fun TvFocusButton(', 'fun TvFilterChip(')
  assert.doesNotMatch(
    focusBtn,
    /fontWeight\s*=\s*if\s*\([^)]*\bfocused\b/,
    'TvFocusButton must keep fontWeight constant across focused and unfocused states'
  )

  const filterChip = extractBlock(ktTheme, 'fun TvFilterChip(', 'fun TvFocusableCard(')
  assert.doesNotMatch(
    filterChip,
    /fontWeight\s*=\s*if\s*\([^)]*\bfocused\b/,
    'TvFilterChip must keep fontWeight constant across focused and unfocused states'
  )
  const chipSize = filterChip.match(/fontSize\s*=\s*(\d+(?:\.\d+)?)\.sp/)
  assert.ok(
    chipSize && Number(chipSize[1]) >= 15,
    'TvFilterChip label must meet the 15.sp TV caption floor'
  )

  const modal = extractBlock(ktTheme, 'fun TvModalOverlay(', 'fun TvBanner(')
  const subtitleSize = modal.match(
    /Text\(\s*subtitle[\s\S]{0,120}?fontSize\s*=\s*(\d+(?:\.\d+)?)\.sp/
  )
  assert.ok(
    subtitleSize && Number(subtitleSize[1]) >= 15,
    'TvModalOverlay subtitle must meet the 15.sp TV caption floor'
  )
})
