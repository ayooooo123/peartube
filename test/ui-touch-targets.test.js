import test from 'node:test'
import assert from 'node:assert/strict'
import { page } from '../src/ui.js'

test('web touch targets reach 44px on phones and coarse pointers without altering fine-pointer defaults', () => {
  const basePlayerPromptIdx = page.indexOf('#pSkipPrompt .btn, #pUpNext .btn { min-height: 32px;')
  assert.ok(
    basePlayerPromptIdx >= 0,
    'fine-pointer desktop compact player prompt rule stays intact'
  )

  const touchMediaRe =
    /@media\s*\(max-width:\s*700px\),\s*\(pointer:\s*coarse\)\s*\{([^}]*\{[^}]*\}[\s\S]*?)\n  \}/
  const touchMatch = page.match(touchMediaRe)
  assert.ok(touchMatch, 'page declares a unified phone and coarse-pointer touch-target media block')
  assert.ok(
    touchMatch.index > basePlayerPromptIdx,
    'touch-target media block appears after the 32px player prompt rule'
  )

  const block = touchMatch[1]
  for (const sel of [
    '.btn',
    '.seg-btn',
    '#playerModal:not(.mini) #pSkipPrompt .btn',
    '#playerModal:not(.mini) #pUpNext .btn'
  ]) {
    assert.ok(block.includes(sel), `touch-target block covers ${sel}`)
  }
  assert.ok(block.includes('min-height: 44px'), 'touch-target block enforces 44px minimum height')
  assert.ok(
    block.includes('#playerModal:not(.mini) #pSkipPrompt .p-skip-dismiss') &&
      block.includes('min-width: 44px'),
    'skip dismiss circle reaches 44px width on touch'
  )
})
