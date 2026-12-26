import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../ios/check-package.mjs', import.meta.url))

function check(t, files, env = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'peartube-package-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  for (const [name, bytes] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, name)), { recursive: true })
    writeFileSync(join(folder, name), bytes)
  }
  const run = spawnSync(process.execPath, [script, folder], {
    encoding: 'utf8',
    env: { ...process.env, ...env }
  })
  assert.ok(!run.stderr.includes(folder), 'the output has only names inside the package')
  return run
}
// A debug path between other bytes, as in a binary.
const binary = (home) =>
  Buffer.concat([
    Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0]),
    Buffer.from(`${home}/src/App.o`),
    Buffer.from([0, 0xff])
  ])

test('a package without the home path passes', (t) => {
  const run = check(t, {
    'PearTube.app/PearTube': binary('/build'),
    'PearTube.app/Info.plist': 'x'
  })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stderr, /Checked 2 files/)
})

test('a home path in a nested binary fails, and the output names the file but not the path', (t) => {
  const { homedir } = userInfo()
  const extension = 'PearTube.app/PlugIns/PearTubeShare.appex/PearTubeShare'
  const run = check(
    t,
    { 'PearTube.app/PearTube': binary('/build'), [extension]: binary(homedir) },
    { HOME: '/elsewhere' }
  )
  assert.equal(run.status, 1)
  assert.ok(run.stderr.includes(extension))
  assert.ok(!run.stderr.includes('PearTube.app/PearTube\n'), 'the clean file is not named')
  assert.ok(!run.stderr.includes(`${homedir}/src`))
})

test('$HOME counts too, and an empty folder does not pass', (t) => {
  assert.equal(
    check(t, { app: binary('/home-of-the-build') }, { HOME: '/home-of-the-build' }).status,
    1
  )
  assert.equal(check(t, {}).status, 1)
})
