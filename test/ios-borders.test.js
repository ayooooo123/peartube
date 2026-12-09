import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const IOS_APP_DIR = join(process.cwd(), 'ios/App')

function listSwiftFiles() {
  return readdirSync(IOS_APP_DIR)
    .filter((name) => name.endsWith('.swift'))
    .sort()
    .map((name) => ({
      name,
      source: readFileSync(join(IOS_APP_DIR, name), 'utf8')
    }))
}

function extractBlock(source, marker, endMarker) {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `Missing marker: ${marker}`)
  const end = endMarker ? source.indexOf(endMarker, start + marker.length) : -1
  return source.slice(start, end < 0 ? source.length : end)
}

test('iOS Theme exposes generated edge tokens, borderless ptCard, ptFieldChrome, and PTColor.divider PTDivider', () => {
  const theme = readFileSync(join(IOS_APP_DIR, 'Theme.swift'), 'utf8')

  for (const token of [
    'static let divider = Color(hex: PTGeneratedTokens.dividerHex, alpha: PTGeneratedTokens.dividerAlpha)',
    'static let fieldEdge = Color(hex: PTGeneratedTokens.fieldEdgeHex)',
    'static let artEdge = Color(hex: PTGeneratedTokens.artEdgeHex, alpha: PTGeneratedTokens.artEdgeAlpha)',
    'static let floatEdge = Color(hex: PTGeneratedTokens.floatEdgeHex, alpha: PTGeneratedTokens.floatEdgeAlpha)',
    'static let overVideoEdge = Color(hex: PTGeneratedTokens.overVideoEdgeHex, alpha: PTGeneratedTokens.overVideoEdgeAlpha)'
  ]) {
    assert.ok(theme.includes(token), `Theme.swift must expose ${token}`)
  }

  const ptCardBlock = extractBlock(theme, 'func ptCard(', 'func ptFieldChrome(')
  assert.match(
    ptCardBlock,
    /fill:\s*Color\s*=\s*PTColor\.raised/,
    'ptCard must default to PTColor.raised'
  )
  assert.match(
    ptCardBlock,
    /cornerRadius:\s*CGFloat\s*=\s*PTRadius\.card/,
    'ptCard must default to PTRadius.card'
  )
  assert.doesNotMatch(ptCardBlock, /strokeBorder|stroke\(/, 'ptCard must not draw a border stroke')

  const fieldChromeBlock = extractBlock(theme, 'func ptFieldChrome(', '\n}')
  assert.ok(
    fieldChromeBlock.includes('PTColor.fieldEdge'),
    'ptFieldChrome must use PTColor.fieldEdge'
  )
  assert.ok(
    fieldChromeBlock.includes('PTColor.brand'),
    'ptFieldChrome must use PTColor.brand when focused'
  )

  const quietBlock = extractBlock(theme, 'struct PTQuietButtonStyle', 'struct PTChipButton')
  assert.match(
    quietBlock,
    /var fill:\s*Color\s*=\s*PTColor\.raised/,
    'PTQuietButtonStyle must accept a fill parameter'
  )
  assert.doesNotMatch(
    quietBlock,
    /PTColor\.line/,
    'PTQuietButtonStyle must not draw a resting PTColor.line border'
  )

  const chipBlock = extractBlock(theme, 'struct PTChipButton', 'struct OptionalIdentifier')
  assert.match(
    chipBlock,
    /var fill:\s*Color\s*=\s*PTColor\.raised/,
    'PTChipButton must default resting fill to PTColor.raised'
  )
  assert.doesNotMatch(
    chipBlock,
    /PTColor\.line/,
    'PTChipButton must not draw a resting PTColor.line border'
  )

  const dividerBlock = extractBlock(theme, 'struct PTDivider', '// MARK:')
  assert.ok(dividerBlock.includes('PTColor.divider'), 'PTDivider must fill with PTColor.divider')
  assert.doesNotMatch(dividerBlock, /PTColor\.line/, 'PTDivider must not use PTColor.line')
})

test('iOS shared primitives use edge tokens instead of PTColor.line or hardcoded artwork gray', () => {
  const sleeves = readFileSync(join(IOS_APP_DIR, 'Sleeves.swift'), 'utf8')
  const opticalFrame = extractBlock(sleeves, 'struct OpticalFrame', 'struct OpticalCircleFrame')
  const opticalCircle = extractBlock(sleeves, 'struct OpticalCircleFrame', 'extension View')
  for (const [label, block] of [
    ['OpticalFrame', opticalFrame],
    ['OpticalCircleFrame', opticalCircle]
  ]) {
    assert.ok(block.includes('PTColor.artEdge'), `${label} must use PTColor.artEdge`)
    assert.doesNotMatch(
      block,
      /140\.0\s*\/\s*255\.0/,
      `${label} must not hardcode dark artEdge RGB`
    )
    assert.doesNotMatch(block, /0xFFFFFF/i, `${label} must not use raw 0xFFFFFF stroke highlights`)
  }

  const hw = readFileSync(join(IOS_APP_DIR, 'HardwarePrimitives.swift'), 'utf8')
  const sw = extractBlock(hw, 'struct PTHardwareSwitch', 'struct PTDiscreteLedBar')
  assert.ok(
    sw.includes('PTColor.fieldEdge'),
    'PTHardwareSwitch off state must use PTColor.fieldEdge'
  )
  assert.doesNotMatch(sw, /PTColor\.line/, 'PTHardwareSwitch must not use PTColor.line')

  const slot = extractBlock(hw, 'struct PTUnpatchedCartridgeSlot', 'struct PTActiveRackModule')
  assert.ok(
    slot.includes('PTColor.fieldEdge'),
    'PTUnpatchedCartridgeSlot dashed border must use PTColor.fieldEdge'
  )
  assert.doesNotMatch(slot, /PTColor\.line/, 'PTUnpatchedCartridgeSlot must not use PTColor.line')
})

test('ios/App has zero decorative PTColor.line or raw white-alpha border strokes and zero inline PTColor.line dividers', () => {
  const forbiddenStroke =
    /\.(?:strokeBorder|stroke|border)\([^)]*(?:\bPTColor\.line\b|\.white\.opacity\(|hex:\s*0x[fF]{6}\s*,\s*alpha)/g
  const forbiddenDivider = /Divider\(\)\.overlay\([^)]*PTColor\.line/g

  const violations = []
  for (const { name, source } of listSwiftFiles()) {
    for (const match of source.matchAll(forbiddenStroke)) {
      const line = source.slice(0, match.index).split('\n').length
      violations.push(`${name}:${line}: forbidden border stroke: ${match[0].replace(/\s+/g, ' ')}`)
    }
    for (const match of source.matchAll(forbiddenDivider)) {
      const line = source.slice(0, match.index).split('\n').length
      violations.push(`${name}:${line}: inline Divider().overlay(PTColor.line...): ${match[0]}`)
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found forbidden iOS border strokes or inline line dividers:\n${violations.join('\n')}`
  )
})

test('every non-alert iOS TextField and SecureField container uses PTColor.fieldEdge chrome', () => {
  const missing = []
  for (const { name, source } of listSwiftFiles()) {
    const lines = source.split('\n')
    for (let i = 0; i < lines.length; i++) {
      if (!/\b(?:TextField|SecureField)\(/.test(lines[i])) continue
      const before = lines.slice(Math.max(0, i - 3), i + 1).join('\n')
      if (/\.alert\(/.test(before)) continue
      const windowAfter = lines.slice(i, Math.min(lines.length, i + 35)).join('\n')
      if (!windowAfter.includes('ptFieldChrome') && !windowAfter.includes('PTColor.fieldEdge')) {
        missing.push(`${name}:${i + 1}: ${lines[i].trim()}`)
      }
    }
  }

  assert.deepEqual(
    missing,
    [],
    `Every non-alert TextField/SecureField container must use ptFieldChrome / PTColor.fieldEdge:\n${missing.join('\n')}`
  )
})
