import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const tokens = JSON.parse(readFileSync(join(ROOT, 'design/tokens.json'), 'utf8'))

// WCAG 2.x relative luminance of an opaque #rrggbb color.
function luminance(hex) {
  const [r, g, b] = hex
    .slice(1)
    .match(/../g)
    .map((h) => parseInt(h, 16) / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

for (const theme of ['dark', 'light']) {
  test(`${theme} text, dim, state colors and fieldEdge meet WCAG contrast on bg, surface and raised`, () => {
    const c = tokens.color[theme]
    assert.match(
      c.fieldEdge ?? '',
      /^#[0-9a-f]{6}$/i,
      `color.${theme}.fieldEdge must be an opaque hex color`
    )
    const checks = [
      ['text', tokens.contrast.body],
      ['dim', tokens.contrast.body],
      ['ok', tokens.contrast.body],
      ['warn', tokens.contrast.body],
      ['bad', tokens.contrast.body],
      ['fieldEdge', tokens.contrast.nonText]
    ]
    for (const [fg, min] of checks) {
      for (const bg of ['bg', 'surface', 'raised']) {
        const ratio = contrast(c[fg], c[bg])
        assert.ok(
          ratio >= min,
          `${theme} ${fg} ${c[fg]} on ${bg} ${c[bg]} is ${ratio.toFixed(3)}:1, below ${min}:1`
        )
      }
    }
  })
}

test('Android TV cards and surfaces get distinct generated tones', () => {
  const kt = readFileSync(
    join(ROOT, 'android/tv/src/main/kotlin/com/peartube/receiver/TvTheme.kt'),
    'utf8'
  )
  const tone = (name) => kt.match(new RegExp(`^val ${name} = (Color\\(0x[0-9A-F]{8}\\))`, 'm'))?.[1]
  assert.ok(tone('TvSurface') && tone('TvCard'), 'TvTheme.kt must define TvSurface and TvCard')
  assert.notEqual(tone('TvCard'), tone('TvSurface'), 'TvCard must not reuse the TvSurface tone')
})
