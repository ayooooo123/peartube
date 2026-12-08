import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('native player Cargo manifests configure platform https and slim codec features', () => {
  for (const rel of ['desktop/Cargo.toml', 'ios/native/Cargo.toml']) {
    const text = readFileSync(rel, 'utf8')
    const line = text.split('\n').find((l) => l.startsWith('player = '))
    assert.ok(line, `${rel} must declare player dependency`)
    assert.match(line, /features\s*=\s*\[[^\]]*"https"/, `${rel} must enable player https feature`)
  }

  const androidText = readFileSync('android/native/Cargo.toml', 'utf8')
  const androidPlayer = androidText.split('\n').find((l) => l.startsWith('player = '))
  assert.ok(androidPlayer, 'android/native/Cargo.toml must declare player dependency')
  assert.doesNotMatch(
    androidPlayer,
    /features\s*=\s*\[[^\]]*"https"/,
    'android/native/Cargo.toml must not enable player https feature (uses LocalStreamProxy)'
  )
  const androidCodecs = androidText.split('\n').find((l) => l.startsWith('codecs = '))
  assert.ok(androidCodecs, 'android/native/Cargo.toml must declare codecs dependency')
  assert.match(
    androidCodecs,
    /default-features\s*=\s*false/,
    'android/native/Cargo.toml must disable default codecs features'
  )
  assert.match(
    androidCodecs,
    /features\s*=\s*\[[^\]]*"android"/,
    'android/native/Cargo.toml must enable codecs android feature'
  )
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
    writeFileSync(
      join(mediaDir, 'Cargo.toml'),
      [
        '# BEGIN pin-oxideav',
        '[patch.crates-io]',
        'oxideav-core = { path = "crates/oxideav-core" }',
        '# END pin-oxideav',
        ''
      ].join('\n')
    )
    const oldRev = 'b'.repeat(40)
    for (const rel of ['desktop/Cargo.toml', 'ios/native/Cargo.toml']) {
      writeFileSync(
        join(dir, rel),
        [
          '[dependencies]',
          `player = { git = "https://github.com/ayooooo123/peartube-media", rev = "${oldRev}", features = ["https"] }`,
          `codecs = { git = "https://github.com/ayooooo123/peartube-media", rev = "${oldRev}" }`,
          ''
        ].join('\n')
      )
    }
    writeFileSync(
      join(dir, 'android/native/Cargo.toml'),
      [
        '[dependencies]',
        `player = { git = "https://github.com/ayooooo123/peartube-media", rev = "${oldRev}" }`,
        `codecs = { git = "https://github.com/ayooooo123/peartube-media", rev = "${oldRev}", default-features = false, features = ["android"] }`,
        ''
      ].join('\n')
    )
    writeFileSync(
      join(dir, 'web/Cargo.toml'),
      [
        '[dependencies]',
        `codecs = { git = "https://github.com/ayooooo123/peartube-media", rev = "${oldRev}" }`,
        ''
      ].join('\n')
    )

    execFileSync('python3', ['sync-player.py', '--local', mediaDir], { cwd: dir })

    for (const rel of ['desktop/Cargo.toml', 'ios/native/Cargo.toml']) {
      const synced = readFileSync(join(dir, rel), 'utf8')
      assert.match(synced, /player = \{ path = "[^"]+\/player", features = \["https"\] \}/)
    }
    const androidSynced = readFileSync(join(dir, 'android/native/Cargo.toml'), 'utf8')
    assert.match(androidSynced, /player = \{ path = "[^"]+\/player" \}/)
    assert.match(
      androidSynced,
      /codecs = \{ path = "[^"]+\/codecs", default-features = false, features = \["android"\] \}/
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
