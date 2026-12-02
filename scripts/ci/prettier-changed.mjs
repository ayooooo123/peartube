#!/usr/bin/env node
// Check Prettier formatting (prettier-config-holepunch) on added/modified JS files only,
// matching scripts/ci/ast_grep_changed.py so legacy files are adopted incrementally.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
let base = 'main'
let write = false
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--base' && args[i + 1]) {
    base = args[++i]
  } else if (args[i] === '--write') {
    write = true
  }
}

const mergeBase = execFileSync('git', ['merge-base', base, 'HEAD'], { encoding: 'utf8' }).trim()
const changed = execFileSync('git', ['diff', '--name-only', '--diff-filter=ACMR', mergeBase], {
  encoding: 'utf8'
})
  .split('\n')
  .map((f) => f.trim())
  .filter((f) => f && /\.(?:js|mjs|cjs)$/.test(f) && existsSync(f))

if (changed.length === 0) {
  console.log('prettier-changed: 0 changed JS files.')
  process.exit(0)
}

const bin = join(process.cwd(), 'node_modules', '.bin', 'prettier')
execFileSync(bin, [write ? '--write' : '--check', '--ignore-unknown', ...changed], {
  stdio: 'inherit'
})
