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
    '#playerModal .btn',
    '#playerModal #pSkipPrompt .btn',
    '#playerModal #pUpNext .btn',
    '#playerModal.mini .p-mini-controls .btn',
    '#playerModal.mini #pAudioUnlockBtn'
  ]) {
    assert.ok(block.includes(sel), `touch-target block covers ${sel}`)
  }
  assert.ok(block.includes('min-height: 44px'), 'touch-target block enforces 44px minimum height')
  assert.ok(
    block.includes('#playerModal #pSkipPrompt .p-skip-dismiss') &&
      block.includes('min-width: 44px'),
    'skip dismiss circle reaches 44px width on touch'
  )
  assert.ok(
    block.includes('#playerModal.mini .p-mini-controls .btn') &&
      block.includes('#playerModal.mini #pMiniRestore') &&
      block.includes(
        '#playerModal.mini #pAudioUnlockBtn { top: 50%; transform: translate(-50%, -50%); }'
      ) &&
      block.includes('#playerModal.mini #pUpNext { bottom: 80px; }'),
    'mini-player touch controls reach 44px width/height, center the audio unlock pill, and lift Up Next clear of mini controls'
  )
  assert.ok(
    block.includes('#playerModal:not(.mini):not(.chrome-hidden) #pSkipPrompt') &&
      block.includes('#playerModal:not(.mini):not(.chrome-hidden) #pUpNext') &&
      block.includes('var(--p-bar-h'),
    'full-player prompts guard chrome-hidden and anchor bottom clearance to --p-bar-h'
  )
})

test('player prompt clearance covers wrapped bars up to 911px coarse and syncs --p-bar-h via ResizeObserver', () => {
  assert.match(
    page,
    /@media\s*\(max-width:\s*700px\),\s*\(pointer:\s*coarse\)\s*and\s*\(max-width:\s*911px\)\s*\{[^}]*#playerModal:not\(\.mini\):not\(\.chrome-hidden\)\s+#pSkipPrompt,\s*#playerModal:not\(\.mini\):not\(\.chrome-hidden\)\s+#pUpNext\s*\{\s*bottom:\s*max\(156px,\s*calc\(var\(--p-bar-h,\s*144px\)\s*\+\s*12px\)\);/,
    'narrow and coarse-pointer widths up to 911px enforce 156px fallback plus live --p-bar-h clearance'
  )
  assert.ok(
    page.includes('function syncPlayerBarHeight') &&
      page.includes("modal.style.setProperty('--p-bar-h'") &&
      page.includes('new ResizeObserver(syncPlayerBarHeight).observe(pBarEl)'),
    'player observes .p-bar height changes to keep --p-bar-h synchronized'
  )
})

test('coarse-pointer top-bar icon buttons reach 44px min-width from 701px upward', () => {
  assert.match(
    page,
    /@media\s*\(pointer:\s*coarse\)\s*and\s*\(min-width:\s*701px\)\s*\{\s*\.bar\s+\.add-link,\s*\.bar\s+\.icon-btn,\s*\.bar\s+\.theme-toggle,\s*\.btn\.dots\s*\{\s*min-width:\s*44px;\s*\}/,
    'coarse-pointer icon buttons enforce min-width: 44px starting at 701px'
  )
})
