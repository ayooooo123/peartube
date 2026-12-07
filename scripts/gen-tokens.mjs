#!/usr/bin/env node
// Generates and verifies committed design tokens and shared UI contract IDs across
// iOS SwiftUI, Android Mobile Compose, Android TV Compose, Desktop GPUI, and Relay Web.
// Usage:
//   node scripts/gen-tokens.mjs          # write generated targets
//   node scripts/gen-tokens.mjs --check  # exit 1 if any target drifted from design/*.json
import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const CHECK = process.argv.includes('--check')

const BEGIN_MARK =
  '// BEGIN GENERATED TOKENS — do not edit by hand; run `node scripts/gen-tokens.mjs`'
const END_MARK = '// END GENERATED TOKENS'

function readJson(rel) {
  return JSON.parse(readFileSync(join(ROOT, rel), 'utf8'))
}

function hex6(raw) {
  const s = String(raw || '')
    .trim()
    .replace(/^#/, '')
    .toUpperCase()
  if (!/^[0-9A-F]{6}$/.test(s)) throw new Error(`Expected 6-digit hex color, got: ${raw}`)
  return s
}

function swiftHex(raw) {
  return `0x${hex6(raw)}`
}
function ktColor(raw) {
  return `Color(0xFF${hex6(raw)})`
}
function rustHex(raw) {
  return `0x${hex6(raw).toLowerCase()}`
}

function toSnakeUpper(key) {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()
}

// Edge colors: a hex color, or a CSS rgba() string for the translucent edges.
const EDGE_KEYS = ['divider', 'fieldEdge', 'artEdge', 'floatEdge', 'overVideoEdge']
const STROKE_KEYS = ['hairline', 'focus', 'tvFocus']

function parseColor(raw) {
  const m = /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/.exec(String(raw).trim())
  if (!m) return { hex: hex6(raw), alpha: 1 }
  const [r, g, b] = m.slice(1, 4).map(Number)
  const alpha = Number(m[4])
  if ([r, g, b].some((c) => c > 255) || !(alpha >= 0 && alpha <= 1)) {
    throw new Error(`Expected rgba() with channels 0-255 and alpha 0-1, got: ${raw}`)
  }
  return {
    hex: [r, g, b]
      .map((c) => c.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase(),
    alpha
  }
}

function ktArgb(raw) {
  const { hex, alpha } = parseColor(raw)
  const a = Math.round(alpha * 255)
    .toString(16)
    .padStart(2, '0')
    .toUpperCase()
  return alpha === 1 ? `Color(0xFF${hex})` : `Color(0x${a}${hex}) // ${raw}`
}

function upperFirst(key) {
  return key[0].toUpperCase() + key.slice(1)
}

function rustF32(n) {
  return Number.isInteger(n) ? `${n}.0` : `${n}`
}

function renderSwift(tokens, contract) {
  const d = tokens.color.dark
  const b = tokens.brand[tokens.brand.decision]
  const src = tokens.source
  const r = tokens.radius
  const scrimStops = tokens.scrim.heroBottom.map((p) => `(${p.stop}, ${p.alpha})`).join(', ')
  const idLines = Object.entries(contract.testIds)
    .map(([k, v]) => `    static let ${k} = "${v}"`)
    .join('\n')
  // Translucent edges emit a hex plus an opacity: Color(hex:alpha:) takes both.
  const edgeLines = EDGE_KEYS.flatMap((k) => {
    const { hex, alpha } = parseColor(d[k])
    const out = [`    static let ${k}Hex: UInt32 = 0x${hex}`]
    if (alpha !== 1) out.push(`    static let ${k}Alpha: Double = ${alpha}`)
    return out
  })
  const strokeLines = STROKE_KEYS.map(
    (k) => `    static let stroke${upperFirst(k)}: CGFloat = ${tokens.stroke[k]}`
  )

  return [
    '// Generated from design/tokens.json and design/ui-contract.json.',
    '// Do not edit by hand; run `node scripts/gen-tokens.mjs`.',
    'import CoreGraphics',
    '',
    'enum PTGeneratedTokens {',
    `    static let bgHex: UInt32 = ${swiftHex(d.bg)}`,
    `    static let surfaceHex: UInt32 = ${swiftHex(d.surface)}`,
    `    static let raisedHex: UInt32 = ${swiftHex(d.raised)}`,
    `    static let lineHex: UInt32 = ${swiftHex(d.line)}`,
    `    static let inkHex: UInt32 = ${swiftHex(d.text)}`,
    `    static let dimHex: UInt32 = ${swiftHex(d.dim)}`,
    `    static let pearlHex: UInt32 = ${swiftHex(d.pearl)}`,
    `    static let pearlInkHex: UInt32 = ${swiftHex(d.pearlInk)}`,
    `    static let brandHex: UInt32 = ${swiftHex(b.base)}`,
    `    static let brandHoverHex: UInt32 = ${swiftHex(b.hover)}`,
    `    static let brandRingHex: UInt32 = ${swiftHex(b.ring)}`,
    `    static let brandOnHex: UInt32 = ${swiftHex(b.on)}`,
    `    static let okHex: UInt32 = ${swiftHex(d.ok)}`,
    `    static let warnHex: UInt32 = ${swiftHex(d.warn)}`,
    `    static let badHex: UInt32 = ${swiftHex(d.bad)}`,
    ...edgeLines,
    '',
    `    static let sourceYoutubeHex: UInt32 = ${swiftHex(src.youtube)}`,
    `    static let sourceSoundCloudHex: UInt32 = ${swiftHex(src.soundcloud)}`,
    `    static let sourceRumbleHex: UInt32 = ${swiftHex(src.rumble)}`,
    `    static let sourceOdyseeHex: UInt32 = ${swiftHex(src.odysee)}`,
    `    static let sourcePeerTubeHex: UInt32 = ${swiftHex(src.peertube)}`,
    '',
    `    static let radiusControl: CGFloat = ${r.control}`,
    `    static let radiusHeroButton: CGFloat = ${r.heroButton}`,
    `    static let radiusCard: CGFloat = ${r.card}`,
    `    static let radiusPanel: CGFloat = ${r.panel}`,
    `    static let radiusHero: CGFloat = ${r.hero}`,
    `    static let heroBottomScrimCurve: [(CGFloat, Double)] = [${scrimStops}]`,
    ...strokeLines,
    '}',
    '',
    'enum PTContractID {',
    idLines,
    '}',
    ''
  ].join('\n')
}

function ktEdgeLines(d, stroke, prefix, dividerName) {
  return [
    `val ${dividerName} = ${ktArgb(d.divider)}`,
    ...EDGE_KEYS.filter((k) => k !== 'divider').map(
      (k) => `val ${prefix}${upperFirst(k)} = ${ktArgb(d[k])}`
    ),
    ...STROKE_KEYS.map((k) => `val ${prefix}Stroke${upperFirst(k)} = ${stroke[k]}.dp`)
  ]
}

function renderAndroidMobileBlock(tokens, contract) {
  const d = tokens.color.dark
  const b = tokens.brand[tokens.brand.decision]
  const src = tokens.source
  const scrimStops = tokens.scrim.heroBottom.map((p) => `${p.stop}f`).join(', ')
  const scrimAlphas = tokens.scrim.heroBottom.map((p) => `${p.alpha}f`).join(', ')
  const idLines = Object.entries(contract.testIds)
    .map(([k, v]) => `    const val ${k} = "${v}"`)
    .join('\n')

  return [
    BEGIN_MARK,
    `val Bg = ${ktColor(d.bg)}`,
    `val CardBg = ${ktColor(d.surface)}`,
    `val CardElevated = ${ktColor(d.raised)}`,
    `val Pearl = ${ktColor(d.pearl)}`,
    `val PearlInk = ${ktColor(d.pearlInk)}`,
    `val Line = ${ktColor(d.line)}`,
    `val Ink = ${ktColor(d.text)}`,
    `val Dim = ${ktColor(d.dim)}`,
    `val Brand = ${ktColor(b.base)}`,
    `val BrandHover = ${ktColor(b.hover)}`,
    `val BrandRing = ${ktColor(b.ring)}`,
    `val BrandOn = ${ktColor(b.on)}`,
    `val Accent = ${ktColor(d.ok)}`,
    `val Warn = ${ktColor(d.warn)}`,
    `val Danger = ${ktColor(d.bad)}`,
    ...ktEdgeLines(d, tokens.stroke, '', 'ListDivider'),
    `val HeroPrimaryInk = ${ktColor(d.pearlInk)}`,
    `val SourceYoutube = ${ktColor(src.youtube)}`,
    `val SourceSoundCloud = ${ktColor(src.soundcloud)}`,
    `val SourceRumble = ${ktColor(src.rumble)}`,
    `val SourceOdysee = ${ktColor(src.odysee)}`,
    `val SourcePeerTube = ${ktColor(src.peertube)}`,
    `val HeroBottomScrimStops = floatArrayOf(${scrimStops})`,
    `val HeroBottomScrimAlphas = floatArrayOf(${scrimAlphas})`,
    '',
    'object ContractIds {',
    idLines,
    '}',
    END_MARK
  ].join('\n')
}

function renderAndroidTvBlock(tokens, contract) {
  const d = tokens.color.dark
  const b = tokens.brand[tokens.brand.decision]
  const src = tokens.source
  const scrimStops = tokens.scrim.heroBottom.map((p) => `${p.stop}f`).join(', ')
  const scrimAlphas = tokens.scrim.heroBottom.map((p) => `${p.alpha}f`).join(', ')
  const idLines = Object.entries(contract.testIds)
    .map(([k, v]) => `    const val ${k} = "${v}"`)
    .join('\n')

  return [
    BEGIN_MARK,
    `val TvBg = ${ktColor(d.bg)}`,
    `val TvSurface = ${ktColor(d.surface)}`,
    '// Cards sit on TvBg, so TvCard takes the raised tone and stays distinct from TvSurface.',
    `val TvCard = ${ktColor(d.raised)}`,
    `val TvCardElevated = ${ktColor(d.raised)}`,
    `val TvLine = ${ktColor(d.line)}`,
    `val TvInk = ${ktColor(d.text)}`,
    `val TvDim = ${ktColor(d.dim)}`,
    `val TvPearl = ${ktColor(d.pearl)}`,
    `val TvPearlInk = ${ktColor(d.pearlInk)}`,
    `val TvBrand = ${ktColor(b.base)}`,
    `val TvBrandHover = ${ktColor(b.hover)}`,
    `val TvBrandRing = ${ktColor(b.ring)}`,
    `val TvBrandOn = ${ktColor(b.on)}`,
    `val TvAccent = ${ktColor(d.ok)}`,
    `val TvWarn = ${ktColor(d.warn)}`,
    `val TvDanger = ${ktColor(d.bad)}`,
    ...ktEdgeLines(d, tokens.stroke, 'Tv', 'TvDivider'),
    `val TvSourceYoutube = ${ktColor(src.youtube)}`,
    `val TvSourceSoundCloud = ${ktColor(src.soundcloud)}`,
    `val TvSourceRumble = ${ktColor(src.rumble)}`,
    `val TvSourceOdysee = ${ktColor(src.odysee)}`,
    `val TvSourcePeerTube = ${ktColor(src.peertube)}`,
    `val TvHeroBottomScrimStops = floatArrayOf(${scrimStops})`,
    `val TvHeroBottomScrimAlphas = floatArrayOf(${scrimAlphas})`,
    '',
    'object TvContractIds {',
    idLines,
    '}',
    END_MARK
  ].join('\n')
}

function renderRust(tokens, contract) {
  const d = tokens.color.dark
  const b = tokens.brand[tokens.brand.decision]
  const src = tokens.source
  const scrim = tokens.scrim.heroBottom.map((p) => `(${p.stop}f32, ${p.alpha}f32)`).join(', ')
  const idLines = Object.entries(contract.testIds)
    .map(([k, v]) => `    pub const ${toSnakeUpper(k)}: &str = "${v}";`)
    .join('\n')
  const edgeLines = EDGE_KEYS.flatMap((k) => {
    const { hex, alpha } = parseColor(d[k])
    const name = toSnakeUpper(k)
    const out = ['#[allow(dead_code)]', `pub const ${name}: u32 = 0x${hex.toLowerCase()};`]
    if (alpha !== 1)
      out.push('#[allow(dead_code)]', `pub const ${name}_ALPHA: f32 = ${rustF32(alpha)};`)
    return out
  })
  const strokeLines = STROKE_KEYS.flatMap((k) => [
    '#[allow(dead_code)]',
    `pub const STROKE_${toSnakeUpper(k)}: f32 = ${rustF32(tokens.stroke[k])};`
  ])

  return [
    '// Generated from design/tokens.json and design/ui-contract.json.',
    '// Do not edit by hand; run `node scripts/gen-tokens.mjs`.',
    `pub const BG: u32 = ${rustHex(d.bg)};`,
    `pub const CARD: u32 = ${rustHex(d.surface)};`,
    `pub const CARD_ELEVATED: u32 = ${rustHex(d.raised)};`,
    `pub const LINE: u32 = ${rustHex(d.line)};`,
    `pub const INK: u32 = ${rustHex(d.text)};`,
    `pub const DIM: u32 = ${rustHex(d.dim)};`,
    `pub const PEARL: u32 = ${rustHex(d.pearl)};`,
    `#[allow(dead_code)]`,
    `pub const PEARL_INK: u32 = ${rustHex(d.pearlInk)};`,
    `pub const BRAND: u32 = ${rustHex(b.base)};`,
    `pub const BRAND_HOVER: u32 = ${rustHex(b.hover)};`,
    `pub const RING: u32 = ${rustHex(b.ring)};`,
    `pub const BRAND_ON: u32 = ${rustHex(b.on)};`,
    `pub const ACCENT: u32 = ${rustHex(d.ok)};`,
    `#[allow(dead_code)]`,
    `pub const WARN: u32 = ${rustHex(d.warn)};`,
    `pub const DANGER: u32 = ${rustHex(d.bad)};`,
    ...edgeLines,
    ...strokeLines,
    '',
    `#[allow(dead_code)]`,
    `pub const SOURCE_YOUTUBE: u32 = ${rustHex(src.youtube)};`,
    `#[allow(dead_code)]`,
    `pub const SOURCE_SOUNDCLOUD: u32 = ${rustHex(src.soundcloud)};`,
    `#[allow(dead_code)]`,
    `pub const SOURCE_RUMBLE: u32 = ${rustHex(src.rumble)};`,
    `#[allow(dead_code)]`,
    `pub const SOURCE_ODYSEE: u32 = ${rustHex(src.odysee)};`,
    `#[allow(dead_code)]`,
    `pub const SOURCE_PEERTUBE: u32 = ${rustHex(src.peertube)};`,
    `#[allow(dead_code)]`,
    `pub const HERO_BOTTOM_SCRIM: [(f32, f32); ${tokens.scrim.heroBottom.length}] = [${scrim}];`,
    '',
    '#[allow(dead_code)]',
    'pub mod contract_ids {',
    idLines,
    '}',
    ''
  ].join('\n')
}

function replaceBlock(content, block, relPath) {
  const start = content.indexOf(BEGIN_MARK)
  const end = content.indexOf(END_MARK)
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`Missing generated token markers in ${relPath}`)
  }
  return content.slice(0, start) + block + content.slice(end + END_MARK.length)
}

function syncFile(relPath, nextContent, diffs) {
  const abs = join(ROOT, relPath)
  let current = ''
  try {
    current = readFileSync(abs, 'utf8')
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  if (current === nextContent) return
  if (CHECK) {
    diffs.push(relPath)
    return
  }
  writeFileSync(abs, nextContent)
}

function checkWebTokens(tokens, diffs) {
  const relPath = 'src/ui.js'
  const text = readFileSync(join(ROOT, relPath), 'utf8')
  const d = tokens.color.dark
  const l = tokens.color.light
  const b = tokens.brand[tokens.brand.decision]
  const dark = {
    '--bg': d.bg,
    '--surface': d.surface,
    '--raised': d.raised,
    '--line': d.line,
    '--text': d.text,
    '--dim': d.dim,
    '--pearl': d.pearl,
    '--pearl-ink': d.pearlInk,
    '--brand': b.base,
    '--brand-hover': b.hover,
    '--ring': b.ring,
    '--on-brand': b.on,
    '--ok': d.ok,
    '--warn': d.warn,
    '--bad': d.bad,
    '--divider': d.divider,
    '--field-edge': d.fieldEdge,
    '--art-edge': d.artEdge,
    '--float-edge': d.floatEdge,
    '--over-video-edge': d.overVideoEdge
  }
  // The light blocks do not set --pearl or --pearl-ink, so light mode keeps the dark pearl and only :root checks it.
  const light = {
    '--bg': l.bg,
    '--surface': l.surface,
    '--raised': l.raised,
    '--line': l.line,
    '--text': l.text,
    '--dim': l.dim,
    '--brand': b.light.base,
    '--brand-hover': b.light.hover,
    '--ring': b.light.ring,
    '--on-brand': b.light.on,
    '--ok': l.ok,
    '--warn': l.warn,
    '--bad': l.bad,
    '--divider': l.divider,
    '--field-edge': l.fieldEdge,
    '--art-edge': l.artEdge,
    '--float-edge': l.floatEdge,
    '--over-video-edge': l.overVideoEdge,
    // elevation.card is a light-only token: a shadow does not show on the dark ground.
    '--elevation-card': tokens.elevation.card
  }
  // An explicit light theme and a system light theme each have their own block; both must match the light tokens.
  const blocks = [
    [':root', /:root\s*\{([^}]*)\}/g, dark],
    ["html[data-theme='light']", /html\[data-theme='light'\]\s*\{([^}]*)\}/g, light],
    [
      'prefers-color-scheme: light',
      /@media \(prefers-color-scheme: light\)\s*\{\s*html\[data-theme='system'\], html:not\(\[data-theme\]\)\s*\{([^}]*)\}/g,
      light
    ]
  ]
  const fullHex = (hex) =>
    /^#[0-9a-f]{3}$/i.test(hex) ? '#' + [...hex.slice(1)].map((c) => c + c).join('') : hex
  const asColor = (value) => {
    try {
      return parseColor(fullHex(value))
    } catch {
      return null
    }
  }
  const squash = (value) =>
    value
      .trim()
      .toLowerCase()
      .replace(/\s*,\s*/g, ',')
      .replace(/\s+/g, ' ')
      .replace(/(^|[^\d])\.(\d)/g, (_, pre, digit) => `${pre}0.${digit}`)
  // Colors compare by channel and alpha (#fff equals #ffffff, .5 equals 0.5); other values compare as text.
  const sameValue = (got, want) => {
    const [g, w] = [asColor(got), asColor(want)]
    if (g && w) return g.hex === w.hex && g.alpha === w.alpha
    return squash(got) === squash(want)
  }
  for (const [name, blockRe, expected] of blocks) {
    // CSS uses the last declaration, so a variable declared twice, in one block or in two blocks with
    // this selector, is drift even when the first value matches.
    const body = [...text.matchAll(blockRe)].map((m) => m[1]).join(';')
    if (!body) {
      diffs.push(`${relPath} (missing ${name} token block)`)
      continue
    }
    for (const [cssVar, want] of Object.entries(expected)) {
      const declRe = new RegExp(`(?<![\\w-])${cssVar}\\s*:\\s*([^;]+)`, 'g')
      const got = [...body.matchAll(declRe)].map((m) => m[1].trim())
      if (got.length > 1) {
        diffs.push(`${relPath} ${name} (${cssVar}: declared ${got.length} times)`)
      } else if (got.length === 0 || !sameValue(got[0], want)) {
        diffs.push(`${relPath} ${name} (${cssVar}: expected ${want}, got ${got[0] ?? 'missing'})`)
      }
    }
  }
}

const tokens = readJson('design/tokens.json')
const contract = readJson('design/ui-contract.json')
const diffs = []

syncFile('ios/App/GeneratedTokens.swift', renderSwift(tokens, contract), diffs)
syncFile('desktop/src/tokens_gen.rs', renderRust(tokens, contract), diffs)

const mobileRel = 'android/app/src/main/kotlin/com/peartube/app/ui/Theme.kt'
const mobileNext = replaceBlock(
  readFileSync(join(ROOT, mobileRel), 'utf8'),
  renderAndroidMobileBlock(tokens, contract),
  mobileRel
)
syncFile(mobileRel, mobileNext, diffs)

const tvRel = 'android/tv/src/main/kotlin/com/peartube/receiver/TvTheme.kt'
const tvNext = replaceBlock(
  readFileSync(join(ROOT, tvRel), 'utf8'),
  renderAndroidTvBlock(tokens, contract),
  tvRel
)
syncFile(tvRel, tvNext, diffs)

checkWebTokens(tokens, diffs)

if (CHECK && diffs.length > 0) {
  process.stderr.write(
    `Token drift detected:\n${diffs.map((d) => `  - ${d}`).join('\n')}\nRun \`node scripts/gen-tokens.mjs\` to sync.\n`
  )
  process.exit(1)
}
if (!CHECK && diffs.length > 0) {
  process.stderr.write(
    `Generated files updated, but manual web token sync still needed:\n${diffs.map((d) => `  - ${d}`).join('\n')}\n`
  )
  process.exit(1)
}
process.stdout.write(CHECK ? 'tokens:check ok\n' : 'tokens:gen ok\n')
