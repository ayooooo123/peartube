import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const buildScript = resolve(dirname(fileURLToPath(import.meta.url)), '../worklet/build.mjs')

test('worklet/build.mjs refuses symlinked node_modules before bare-pack runs', () => {
  const base = mkdtempSync(join(tmpdir(), 'pt-worklet-guard-'))
  try {
    const targetNm = join(base, 'shared-node_modules')
    mkdirSync(targetNm)

    const linkedCheckout = join(base, 'wt-linked')
    mkdirSync(linkedCheckout)
    symlinkSync(targetNm, join(linkedCheckout, 'node_modules'))

    const res = spawnSync(
      process.execPath,
      [buildScript, 'android-arm64', join(base, 'out/worker.bundle'), join(base, 'out/addons')],
      { env: { ...process.env, PEARTUBE_WORKLET_ROOT: linkedCheckout }, encoding: 'utf8' }
    )
    assert.notEqual(res.status, 0, 'packing with symlinked node_modules must fail')
    assert.match(res.stderr, /node_modules.*symlink/i, 'error must explain that symlinked node_modules breaks bare-pack')

    const realCheckout = join(base, 'wt-real')
    mkdirSync(join(realCheckout, 'node_modules'), { recursive: true })
    const resReal = spawnSync(
      process.execPath,
      [buildScript, 'android-arm64', join(base, 'out2/worker.bundle'), join(base, 'out2/addons')],
      { env: { ...process.env, PEARTUBE_WORKLET_ROOT: realCheckout }, encoding: 'utf8' }
    )
    assert.doesNotMatch(resReal.stderr, /node_modules.*symlink/i, 'real node_modules directory must pass the symlink guard')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
