import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const UI_DIR = join(process.cwd(), 'android/app/src/main/kotlin/com/peartube/app/ui')

function readUi(name) {
  return readFileSync(join(UI_DIR, name), 'utf8')
}

function uiFiles() {
  return readdirSync(UI_DIR)
    .filter((f) => f.endsWith('.kt'))
    .sort()
}

test('Android phone Theme.kt defines borderless cardSurface, ArtEdge opticalFrame, and FieldEdge fieldColors', () => {
  const theme = readUi('Theme.kt')

  const cardSurfaceStart = theme.indexOf('fun Modifier.cardSurface(')
  assert.ok(cardSurfaceStart >= 0, 'Theme.kt must define Modifier.cardSurface')
  const cardSurfaceBlock = theme.slice(cardSurfaceStart, cardSurfaceStart + 400)
  assert.ok(
    cardSurfaceBlock.includes('level: Color = CardElevated'),
    'cardSurface must default to CardElevated'
  )
  assert.equal(
    cardSurfaceBlock.includes('.border('),
    false,
    'cardSurface must not draw a resting border'
  )

  const opticalStart = theme.indexOf('fun Modifier.opticalFrame(')
  assert.ok(opticalStart >= 0, 'Theme.kt must define Modifier.opticalFrame')
  const opticalEnd = theme.indexOf('\nfun Modifier.', opticalStart + 1)
  const opticalBody = theme.slice(opticalStart, opticalEnd < 0 ? theme.length : opticalEnd)
  assert.ok(opticalBody.includes('ArtEdge'), 'opticalFrame must use the generated ArtEdge token')
  const afterGenerated = theme.slice(theme.indexOf('// END GENERATED TOKENS'))
  assert.equal(
    afterGenerated.includes('0x2E8C91A0'),
    false,
    'Theme.kt must not duplicate the hardcoded 0x2E8C91A0 hairline outside generated ArtEdge'
  )

  const fieldStart = theme.indexOf('fun fieldColors()')
  assert.ok(fieldStart >= 0, 'Theme.kt must define fieldColors()')
  const fieldBody = theme.slice(fieldStart, fieldStart + 450)
  assert.ok(
    fieldBody.includes('unfocusedBorderColor = FieldEdge'),
    'fieldColors() must set unfocusedBorderColor = FieldEdge for WCAG 1.4.11 contrast'
  )
})

function findClosingParen(src, openIdx) {
  let depth = 0
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === '(') depth++
    else if (src[i] === ')') depth--
    if (depth === 0) return i + 1
  }
  return openIdx + 1
}

test('Android phone UI has no decorative Line, GlassBorder, FloatingDockBorder, GlassHighlight, or raw white-alpha borders', () => {
  const forbiddenBorderColor =
    /\b(Line|GlassBorder|FloatingDockBorder|GlassHighlight)\b|\bColor\.White\.copy|0[xX][0-9a-fA-F]{2}[fF]{6}\b/
  const violations = []

  for (const file of uiFiles()) {
    const src = readUi(file)
    for (const match of src.matchAll(/(?:\.border|BorderStroke)\s*\(/g)) {
      const end = findClosingParen(src, match.index + match[0].length - 1)
      const callText = src.slice(match.index, end)
      if (!forbiddenBorderColor.test(callText)) continue
      const line = src.slice(0, match.index).split('\n').length
      violations.push(`${file}:${line}: ${callText.replace(/\s+/g, ' ').slice(0, 120)}`)
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found forbidden decorative borders in android/app UI:\n${violations.join('\n')}`
  )
})

test('Android phone UI uses ListDivider instead of Line in HorizontalDivider and restricts opticalFrame to artwork', () => {
  const dividerViolations = []
  for (const file of uiFiles()) {
    const src = readUi(file)
    for (const match of src.matchAll(/HorizontalDivider\s*\(/g)) {
      const end = findClosingParen(src, match.index + match[0].length - 1)
      const callText = src.slice(match.index, end)
      if (/\bLine\b/.test(callText)) {
        const line = src.slice(0, match.index).split('\n').length
        dividerViolations.push(`${file}:${line}: ${callText.replace(/\s+/g, ' ')}`)
      }
    }
  }
  assert.deepEqual(
    dividerViolations,
    [],
    `Found HorizontalDivider using Line instead of ListDivider:\n${dividerViolations.join('\n')}`
  )

  const nonArtworkFiles = [
    'SettingsScreen.kt',
    'Dialogs.kt',
    'ExternalStreamingScreens.kt',
    'HardwarePrimitives.kt',
    'PearlOrbNavigator.kt',
    'ProvenanceComponents.kt',
    'SoulseekBrowserScreen.kt'
  ]
  for (const file of nonArtworkFiles) {
    const src = readUi(file)
    assert.equal(
      src.includes('.opticalFrame('),
      false,
      `${file} must use cardSurface() on cards/panels instead of opticalFrame()`
    )
  }
})

test('Android phone UI passes fieldColors() to every OutlinedTextField', () => {
  const missingFieldColors = []
  for (const file of uiFiles()) {
    const src = readUi(file)
    for (const match of src.matchAll(/\bOutlinedTextField\s*\(/g)) {
      const end = findClosingParen(src, match.index + match[0].length - 1)
      const callText = src.slice(match.index, end)
      if (!/\bfieldColors\s*\(\)/.test(callText)) {
        const line = src.slice(0, match.index).split('\n').length
        missingFieldColors.push(`${file}:${line}`)
      }
    }
  }
  assert.deepEqual(
    missingFieldColors,
    [],
    `Found OutlinedTextField missing colors = fieldColors():\n${missingFieldColors.join('\n')}`
  )
})

test('kt-no-line-border enforces severity: error with zero hits across android/app and android/tv', () => {
  const ktRule = readFileSync(join(process.cwd(), 'ast-grep/rules/kt-no-line-border.yml'), 'utf8')
  assert.match(ktRule, /^severity:\s*error$/m, 'kt-no-line-border.yml must enforce severity: error')

  if (spawnSync('ast-grep', ['--version'], { stdio: 'ignore' }).status === 0) {
    const scan = spawnSync(
      'ast-grep',
      ['scan', '--filter', 'kt-no-line-border', '--json', 'android/app/', 'android/tv/'],
      { encoding: 'utf8' }
    )
    assert.equal(scan.status, 0, `ast-grep kt-no-line-border failed: ${scan.stderr}`)
    assert.deepEqual(
      JSON.parse(scan.stdout || '[]'),
      [],
      'ast-grep kt-no-line-border must have 0 hits in android/app/ and android/tv/'
    )
  }
})
