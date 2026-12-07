import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const UI_DIR = join(process.cwd(), 'android/app/src/main/kotlin/com/peartube/app/ui')

test('Android shared buttons keep compact vertical padding and ellipsis to prevent text clipping', () => {
  const theme = readFileSync(join(UI_DIR, 'Theme.kt'), 'utf8')
  const buttonNames = [
    'PrimaryBrandButton',
    'HeroPrimaryButton',
    'HeroGlassButton',
    'PrimaryLightButton',
    'QuietActionButton'
  ]
  for (const name of buttonNames) {
    const start = theme.indexOf(`fun ${name}(`)
    assert.ok(start >= 0, `Missing ${name} in Theme.kt`)
    const next = theme.indexOf('\n@Composable', start + 1)
    const body = theme.slice(start, next < 0 ? theme.length : next)
    const match = body.match(/vertical\s*=\s*(\d+(?:\.\d+)?)\.dp/)
    assert.ok(match, `${name} must declare explicit vertical contentPadding`)
    const verticalDp = Number(match[1])
    assert.ok(
      verticalDp <= 6,
      `${name} vertical contentPadding (${verticalDp}dp) must be <= 6dp to prevent vertical text clipping`
    )
    assert.ok(
      body.includes('overflow = TextOverflow.Ellipsis'),
      `${name} must set overflow = TextOverflow.Ellipsis`
    )
    assert.ok(body.includes('maxLines = 1'), `${name} must set maxLines = 1`)
  }
})

test('Android SettingsScreen and PlayScreen avoid rigid .height() clipping on Hero buttons', () => {
  const rigidHeightRe =
    /(?:HeroPrimaryButton|HeroGlassButton)\s*\((?:(?!\n\s*\))[\s\S])*?\.height\(\d+(?:\.\d+)?\.dp\)/
  for (const file of ['SettingsScreen.kt', 'PlayScreen.kt']) {
    const src = readFileSync(join(UI_DIR, file), 'utf8')
    const hit = src.match(rigidHeightRe)
    assert.equal(
      hit,
      null,
      `${file} uses rigid .height(...) on a Hero button; use .heightIn(min = ...) instead`
    )
  }
})
