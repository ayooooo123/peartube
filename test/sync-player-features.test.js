import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('native player Cargo manifests enable the https feature', () => {
  for (const rel of ['android/native/Cargo.toml', 'desktop/Cargo.toml', 'ios/native/Cargo.toml']) {
    const text = readFileSync(rel, 'utf8')
    const line = text.split('\n').find(l => l.startsWith('player = '))
    assert.ok(line, `${rel} must declare player dependency`)
    assert.match(line, /features\s*=\s*\[[^\]]*"https"/, `${rel} must enable player https feature`)
  }
})

test('sync-player.py preserves trailing dependency options such as features when syncing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-sync-player-'))
  try {
    const mediaDir = join(dir, 'media')
    mkdirSync(join(mediaDir, 'crates/player'), { recursive: true })
    mkdirSync(join(dir, 'desktop'), { recursive: true })
    mkdirSync(join(dir, 'android/native'), { recursive: true })
    mkdirSync(join(dir, 'ios/native'), { recursive: true })
    mkdirSync(join(dir, 'web'), { recursive: true })
    writeFileSync(join(dir, 'sync-player.py'), readFileSync('sync-player.py', 'utf8'))
    writeFileSync(join(mediaDir, 'Cargo.toml'), [
      '# BEGIN pin-oxideav',
      '[patch.crates-io]',
      'oxideav-core = { path = "crates/oxideav-core" }',
      '# END pin-oxideav',
      '',
    ].join('\n'))
    const oldRev = 'b'.repeat(40)
    for (const rel of ['desktop/Cargo.toml', 'android/native/Cargo.toml', 'ios/native/Cargo.toml']) {
      writeFileSync(join(dir, rel), [
        '[dependencies]',
        `player = { git = "https://github.com/ayooooo123/peartube-media", rev = "${oldRev}", features = ["https"] }`,
        `codecs = { git = "https://github.com/ayooooo123/peartube-media", rev = "${oldRev}" }`,
        '',
      ].join('\n'))
    }
    writeFileSync(join(dir, 'web/Cargo.toml'), [
      '[dependencies]',
      `codecs = { git = "https://github.com/ayooooo123/peartube-media", rev = "${oldRev}" }`,
      '',
    ].join('\n'))

    execFileSync('python3', ['sync-player.py', '--local', mediaDir], { cwd: dir })

    for (const rel of ['desktop/Cargo.toml', 'android/native/Cargo.toml', 'ios/native/Cargo.toml']) {
      const synced = readFileSync(join(dir, rel), 'utf8')
      assert.match(synced, /player = \{ path = "[^"]+\/player", features = \["https"\] \}/)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
