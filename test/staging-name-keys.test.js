import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import * as staging from '../src/providers/staging.js'

// On a case-insensitive or normalization-insensitive volume (APFS, NTFS), `Clip.m4a` and `clip.m4a` are one file:
// the second move of a placement replaces the first. These tests plan names in a folder that does not exist yet, so
// no host lookup can find a collision: the plan alone must keep the names apart, on every host.
const scratch = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'staging-name-keys-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
const plan = (dir, names) => {
  assert.equal(typeof staging.freePaths, 'function', 'staging.js exports freePaths')
  return staging.freePaths(dir, names).map((p) => basename(p))
}

test('one placement gives names that differ only in case different numbers', (t) => {
  const dir = join(scratch(t), 'Album')
  assert.deepEqual(plan(dir, ['Clip.m4a', 'clip.m4a', 'CLIP.m4a']), [
    'Clip.m4a',
    'clip (2).m4a',
    'CLIP (3).m4a'
  ])
})

test('one placement gives the NFC and NFD forms of a name different numbers', (t) => {
  const dir = join(scratch(t), 'Album')
  const nfc = 'Caf\u00e9.m4a'
  const nfd = 'Cafe\u0301.m4a'
  assert.deepEqual(plan(dir, [nfc, nfd, 'CAF\u00c9.m4a']), [
    nfc,
    'Cafe\u0301 (2).m4a',
    'CAF\u00c9 (3).m4a'
  ])
})

test('a numbered name in the placement takes that number for every case of the name', (t) => {
  const dir = join(scratch(t), 'Album')
  assert.deepEqual(plan(dir, ['Clip (2).m4a', 'clip.m4a', 'CLIP.m4a']), [
    'Clip (2).m4a',
    'clip.m4a',
    'CLIP (3).m4a'
  ])
})

test('a planned path in `taken` takes the names with its key', (t) => {
  const dir = join(scratch(t), 'Album')
  assert.equal(
    staging.freePath(dir, 'clip.m4a', new Set([join(dir, 'Clip.m4a')])),
    join(dir, 'clip (2).m4a')
  )
})

test('a file or sidecar already in the folder takes the names with its key, and stays as it was', (t) => {
  const dir = scratch(t)
  writeFileSync(join(dir, 'Clip.m4a'), 'the owner’s clip')
  writeFileSync(join(dir, 'clip (2).m4a.json'), '{"id":"theirs"}')
  assert.deepEqual(plan(dir, ['CLIP.m4a']), ['CLIP (3).m4a'])
  assert.deepEqual(readdirSync(dir).sort(), ['Clip.m4a', 'clip (2).m4a.json'])
  assert.equal(readFileSync(join(dir, 'Clip.m4a'), 'utf8'), 'the owner’s clip')
  assert.equal(readFileSync(join(dir, 'clip (2).m4a.json'), 'utf8'), '{"id":"theirs"}')
})
