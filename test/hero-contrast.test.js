import test from 'node:test'
import assert from 'node:assert/strict'
import { page } from '../src/ui.js'

function srgbToLin(c) {
  const v = c / 255
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
}

function luminance([r, g, b]) {
  return 0.2126 * srgbToLin(r) + 0.7152 * srgbToLin(g) + 0.0722 * srgbToLin(b)
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

function blendOver([fr, fg, fb, fa], [br, bg, bb]) {
  return [fr * fa + br * (1 - fa), fg * fa + bg * (1 - fa), fb * fa + bb * (1 - fa)]
}

function hexToRgb(hex) {
  const h = hex.replace('#', '')
  const full = h.length === 3 ? h.replace(/(.)/g, '$1$1') : h
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16)
  ]
}

function parseColor(token, vars) {
  const s = token.trim()
  if (s === 'transparent') return [0, 0, 0, 0]
  const varMatch = /^var\(\s*(--[\w-]+)\s*\)$/.exec(s)
  if (varMatch) return parseColor(vars[varMatch[1]], vars)
  const mixMatch =
    /^color-mix\(\s*in srgb,\s*var\(\s*(--[\w-]+)\s*\)\s+([\d.]+)%,\s*transparent\s*\)$/.exec(s)
  if (mixMatch) {
    const [r, g, b] = parseColor(vars[mixMatch[1]], vars)
    return [r, g, b, Number(mixMatch[2]) / 100]
  }
  const rgbaMatch =
    /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/.exec(s)
  if (rgbaMatch) {
    return [
      Number(rgbaMatch[1]),
      Number(rgbaMatch[2]),
      Number(rgbaMatch[3]),
      rgbaMatch[4] === undefined ? 1 : Number(rgbaMatch[4])
    ]
  }
  if (s.startsWith('#')) return [...hexToRgb(s), 1]
  throw new Error(`Unsupported color token in hero scrim: ${s}`)
}

function splitTopLevel(str) {
  const parts = []
  let depth = 0
  let start = 0
  for (let i = 0; i < str.length; i++) {
    const ch = str[i]
    if (ch === '(') depth++
    else if (ch === ')') depth--
    else if (ch === ',' && depth === 0) {
      parts.push(str.slice(start, i).trim())
      start = i + 1
    }
  }
  parts.push(str.slice(start).trim())
  return parts
}

function parseLinearGradient(expr, vars) {
  const inner = expr
    .trim()
    .replace(/^linear-gradient\(/, '')
    .replace(/\)$/, '')
  const parts = splitTopLevel(inner)
  const angle = Number(parts[0].replace('deg', '').trim())
  const rawStops = parts.slice(1)
  const stops = rawStops.map((part, idx) => {
    const posMatch = /^(.*?)\s+([\d.]+)%$/.exec(part)
    if (posMatch) {
      return { color: parseColor(posMatch[1], vars), pos: Number(posMatch[2]) / 100 }
    }
    const pos = rawStops.length === 1 ? 0 : idx / (rawStops.length - 1)
    return { color: parseColor(part, vars), pos }
  })
  return { angle, stops }
}

function sampleGradient(grad, t) {
  const { stops } = grad
  if (t <= stops[0].pos) return stops[0].color
  if (t >= stops[stops.length - 1].pos) return stops[stops.length - 1].color
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i]
    const b = stops[i + 1]
    if (t >= a.pos && t <= b.pos) {
      const span = b.pos - a.pos || 1
      const f = (t - a.pos) / span
      return [
        a.color[0] + (b.color[0] - a.color[0]) * f,
        a.color[1] + (b.color[1] - a.color[1]) * f,
        a.color[2] + (b.color[2] - a.color[2]) * f,
        a.color[3] + (b.color[3] - a.color[3]) * f
      ]
    }
  }
  return stops[stops.length - 1].color
}

function compositeHeroBackground(bgExpr, xFrac, yFrac, backdropRgb, vars) {
  const layers = splitTopLevel(bgExpr)
    .map((layer) => {
      const m = /^var\(\s*(--[\w-]+)\s*\)$/.exec(layer)
      return m ? vars[m[1]] : layer
    })
    .filter((layer) => layer && layer !== 'none')
  // CSS background layers paint last-to-first (bottom to top).
  let rgb = backdropRgb
  for (let i = layers.length - 1; i >= 0; i--) {
    const grad = parseLinearGradient(layers[i], vars)
    const t = grad.angle === 90 ? xFrac : yFrac
    rgb = blendOver(sampleGradient(grad, t), rgb)
  }
  return rgb
}

function extractHeroScrimBlocks() {
  const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(page)
  assert.ok(styleMatch, 'page must contain an inline <style> block')
  const css = styleMatch[1]

  const allScrimRules = [
    ...css.matchAll(
      /\.home-hero::after,\s*\.watch-hero::after,\s*\.tonight-card::after\s*\{([^}]*)\}/g
    )
  ]
  assert.ok(allScrimRules.length >= 1, 'expected shared hero ::after scrim rule')

  const defaultBgMatch = /background\s*:\s*([^;]+)/.exec(allScrimRules[0][1])
  assert.ok(defaultBgMatch, 'default hero ::after rule must declare background')

  const narrowMediaMatches = [
    ...css.matchAll(/@media\s*\(max-width:\s*700px\)\s*\{([\s\S]*?)\n\s*\}/g)
  ]
  assert.ok(narrowMediaMatches.length > 0, 'expected @media (max-width: 700px) block')
  let narrowBgMatch = null
  for (const m of narrowMediaMatches) {
    const rule =
      /\.home-hero::after,\s*\.watch-hero::after,\s*\.tonight-card::after\s*\{([^}]*)\}/.exec(m[1])
    if (rule) {
      const bg = /background\s*:\s*([^;]+)/.exec(rule[1])
      if (bg) narrowBgMatch = bg
    }
  }

  return {
    css,
    defaultBg: defaultBgMatch[1].trim(),
    narrowBg: narrowBgMatch ? narrowBgMatch[1].trim() : defaultBgMatch[1].trim()
  }
}

const THEME_VARS = {
  dark: {
    '--bg': '#0c0d11',
    '--raised': '#1c2030',
    '--pearl': '#eae6dd',
    '--hero-end': '#1c2030',
    '--hero-lip': 'linear-gradient(180deg, transparent 80%, #1c2030 100%)'
  },
  light: {
    '--bg': '#f1f3f6',
    '--raised': '#e7ebf1',
    '--pearl': '#eae6dd',
    '--hero-end': 'rgba(6,7,10,.96)',
    '--hero-lip': 'none'
  }
}

test('hero scrim never uses var(--bg) and preserves --hero-lip and --hero-end', () => {
  const { css, defaultBg, narrowBg } = extractHeroScrimBlocks()
  assert.doesNotMatch(
    defaultBg,
    /var\(\s*--bg\s*\)/,
    'default hero scrim must not paint theme var(--bg) behind white hero text'
  )
  assert.doesNotMatch(
    narrowBg,
    /var\(\s*--bg\s*\)/,
    'narrow hero scrim must not paint theme var(--bg) behind white hero text'
  )
  assert.match(
    defaultBg,
    /^var\(\s*--hero-lip\s*\),/,
    'default hero scrim must keep var(--hero-lip) on top'
  )
  assert.match(
    narrowBg,
    /^var\(\s*--hero-lip\s*\),/,
    'narrow hero scrim must keep var(--hero-lip) on top'
  )
  assert.match(
    defaultBg,
    /var\(\s*--hero-end\s*\)\s*100%/,
    'default hero scrim must end with var(--hero-end)'
  )
  assert.match(
    narrowBg,
    /var\(\s*--hero-end\s*\)\s*100%/,
    'narrow hero scrim must end with var(--hero-end)'
  )
  assert.match(
    css,
    /\.home-hero\s+\.meta,\s*\.watch-hero\s+\.meta,\s*\.tonight-card\s+\.meta\s*\{[^}]*color:\s*var\(--on-media-dim\)/,
    'hero .meta must use --on-media-dim so light theme meta stays legible on dark scrim'
  )
})

test('hero scrim meets WCAG contrast over pure-white backdrop in dark and light themes at 1440px and 390px', () => {
  const { defaultBg, narrowBg } = extractHeroScrimBlocks()
  const whiteArt = [255, 255, 255]
  const eyebrowFg = [234, 230, 221, 0.84]
  const titleFg = [255, 255, 255, 1]
  const factsFg = [255, 255, 255, 0.9]
  const detailsBtnBg = [255, 255, 255, 0.16]

  const checks = [
    // Desktop (1440px): worst-case corners of eyebrow, 2-line title, facts, and Details button
    { label: 'desktop-eyebrow', bg: defaultBg, x: 0.08, y: 0.15, fg: eyebrowFg, min: 7.0 },
    { label: 'desktop-title-2line', bg: defaultBg, x: 0.36, y: 0.22, fg: titleFg, min: 7.0 },
    { label: 'desktop-facts', bg: defaultBg, x: 0.18, y: 0.62, fg: factsFg, min: 7.0 },
    {
      label: 'desktop-details-btn',
      bg: defaultBg,
      x: 0.2,
      y: 0.82,
      fg: titleFg,
      overBtn: true,
      min: 7.0
    },
    // Narrow (390px): full-width title, eyebrow, facts, and Details button over pure-white backdrop
    { label: 'mobile-eyebrow', bg: narrowBg, x: 0.26, y: 0.09, fg: eyebrowFg, min: 7.0 },
    { label: 'mobile-title-2line', bg: narrowBg, x: 0.94, y: 0.2, fg: titleFg, min: 7.0 },
    { label: 'mobile-facts', bg: narrowBg, x: 0.9, y: 0.52, fg: factsFg, min: 7.0 },
    {
      label: 'mobile-details-btn',
      bg: narrowBg,
      x: 0.7,
      y: 0.79,
      fg: titleFg,
      overBtn: true,
      min: 7.0
    }
  ]

  for (const [theme, vars] of Object.entries(THEME_VARS)) {
    for (const c of checks) {
      let bgRgb = compositeHeroBackground(c.bg, c.x, c.y, whiteArt, vars)
      if (c.overBtn) bgRgb = blendOver(detailsBtnBg, bgRgb)
      const paintedFg = blendOver(c.fg, bgRgb)
      const ratio = contrast(paintedFg, bgRgb)
      assert.ok(
        ratio >= c.min,
        `${theme} ${c.label} over #ffffff backdrop has contrast ${ratio.toFixed(2)}:1, below ${c.min}:1`
      )
    }
  }

  // Dark hero bottom lip must stay >= 1.2:1 against --bg across the full width at both widths.
  const darkBg = hexToRgb(THEME_VARS.dark['--bg'])
  for (const [label, bgExpr] of [
    ['desktop', defaultBg],
    ['mobile', narrowBg]
  ]) {
    for (const x of [0.07, 0.5, 0.93]) {
      const lipRgb = compositeHeroBackground(bgExpr, x, 1.0, whiteArt, THEME_VARS.dark)
      const ratio = contrast(lipRgb, darkBg)
      assert.ok(
        ratio >= 1.2,
        `dark ${label} hero bottom lip at x=${Math.round(x * 100)}% is ${ratio.toFixed(3)}:1 vs --bg, below 1.2:1`
      )
    }
  }

  // Desktop top-right artwork must not be dimmed by the vertical 180deg scrim (0 at 0%, .02 at 12%).
  for (const [theme, vars] of Object.entries(THEME_VARS)) {
    const topRightRgb = compositeHeroBackground(defaultBg, 0.95, 0.05, whiteArt, vars)
    const visibility = (topRightRgb[0] + topRightRgb[1] + topRightRgb[2]) / (3 * 255)
    assert.ok(
      visibility >= 0.95,
      `${theme} desktop top-right artwork visibility is ${(visibility * 100).toFixed(1)}%, below 95%`
    )
  }
})

function extractCssVars(blockText) {
  const vars = {}
  for (const m of blockText.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) {
    vars[m[1]] = m[2].trim()
  }
  return vars
}

function extractThemeTokenMaps(css) {
  const rootBody = [...css.matchAll(/:root\s*\{([^}]*)\}/g)].map((m) => m[1]).join(';')
  const lightExplicitBody = [...css.matchAll(/html\[data-theme='light'\]\s*\{([^}]*)\}/g)]
    .map((m) => m[1])
    .join(';')
  const lightMediaBody = [
    ...css.matchAll(
      /@media\s*\(prefers-color-scheme:\s*light\)\s*\{\s*html\[data-theme='system'\],\s*html:not\(\[data-theme\]\)\s*\{([^}]*)\}/g
    )
  ]
    .map((m) => m[1])
    .join(';')

  const darkVars = extractCssVars(rootBody)
  return {
    dark: darkVars,
    'light-explicit': { ...darkVars, ...extractCssVars(lightExplicitBody) },
    'light-media': { ...darkVars, ...extractCssVars(lightMediaBody) }
  }
}

test('hero progress fill and focus ring meet WCAG 1.4.11 >= 3:1 in dark and light themes', () => {
  const { css, defaultBg, narrowBg } = extractHeroScrimBlocks()
  const themeVars = extractThemeTokenMaps(css)

  const trackRule =
    /\.home-hero\s+\.hero-prog,\s*\.watch-hero\s+\.hero-prog,\s*\.tonight-card\s+\.hero-prog\s*\{([^}]*)\}/.exec(
      css
    )
  assert.ok(trackRule, 'expected shared hero .hero-prog track rule')
  const trackBgMatch = /background\s*:\s*([^;]+)/.exec(trackRule[1])
  assert.ok(trackBgMatch, 'hero .hero-prog track rule must declare background')

  const fillRule =
    /\.home-hero\s+\.hero-prog\s*>\s*i,\s*\.watch-hero\s+\.hero-prog\s*>\s*i,\s*\.tonight-card\s+\.hero-prog\s*>\s*i\s*\{([^}]*)\}/.exec(
      css
    )
  assert.ok(fillRule, 'expected shared hero .hero-prog > i fill rule')
  const fillBgMatch = /background\s*:\s*([^;]+)/.exec(fillRule[1])
  assert.ok(fillBgMatch, 'hero .hero-prog > i rule must declare background')

  const focusRule =
    /\.home-hero\s+:focus-visible,\s*\.watch-hero\s+:focus-visible,\s*\.tonight-card\s+:focus-visible\s*\{([^}]*)\}/.exec(
      css
    )
  assert.ok(focusRule, 'expected shared hero :focus-visible rule')
  const focusColorMatch = /outline-color\s*:\s*([^;]+)/.exec(focusRule[1])
  assert.ok(focusColorMatch, 'hero :focus-visible rule must declare outline-color')

  const backdrops = [
    ['no-art', [15, 17, 22]],
    ['white-art', [255, 255, 255]]
  ]
  const progSamples = [
    // .watch-hero .hero-prog has width: min(380px, 80%) above .hero-acts (y ≈ 0.72).
    { label: 'desktop-1440-left', bg: defaultBg, x: 0.02, y: 0.72 },
    { label: 'desktop-1440-right', bg: defaultBg, x: 0.3, y: 0.72 },
    { label: 'tablet-768-right', bg: defaultBg, x: 0.57, y: 0.72 },
    { label: 'mobile-390-left', bg: narrowBg, x: 0.06, y: 0.72 },
    { label: 'mobile-390-right', bg: narrowBg, x: 0.78, y: 0.72 }
  ]

  for (const [theme, vars] of Object.entries(themeVars)) {
    const scrimTheme = theme === 'dark' ? THEME_VARS.dark : THEME_VARS.light
    const trackColor = parseColor(trackBgMatch[1], vars)
    const fillColor = parseColor(fillBgMatch[1], vars)
    const focusColor = parseColor(focusColorMatch[1], vars)

    for (const [backdropName, backdropRgb] of backdrops) {
      for (const s of progSamples) {
        const scrimRgb = compositeHeroBackground(s.bg, s.x, s.y, backdropRgb, scrimTheme)
        const trackRgb = blendOver(trackColor, scrimRgb)
        const fillRgb = blendOver(fillColor, trackRgb)
        const vsTrack = contrast(fillRgb, trackRgb)
        const vsScrim = contrast(fillRgb, scrimRgb)
        assert.ok(
          vsTrack >= 3.0,
          `${theme} ${backdropName} ${s.label} .hero-prog > i fill-vs-track is ${vsTrack.toFixed(2)}:1, below 3.0:1`
        )
        assert.ok(
          vsScrim >= 3.0,
          `${theme} ${backdropName} ${s.label} .hero-prog > i fill-vs-scrim is ${vsScrim.toFixed(2)}:1, below 3.0:1`
        )
      }

      for (const [label, bg, x, y] of [
        ['desktop-btn', defaultBg, 0.2, 0.82],
        ['mobile-btn', narrowBg, 0.7, 0.79]
      ]) {
        const scrimRgb = compositeHeroBackground(bg, x, y, backdropRgb, scrimTheme)
        const ringRgb = blendOver(focusColor, scrimRgb)
        const ringRatio = contrast(ringRgb, scrimRgb)
        assert.ok(
          ringRatio >= 3.0,
          `${theme} ${backdropName} ${label} :focus-visible outline-vs-scrim is ${ringRatio.toFixed(2)}:1, below 3.0:1`
        )
      }
    }
  }
})
