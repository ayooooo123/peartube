import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const HOME = '/home-of-the-build'
const EXTENSION = 'PlugIns/PearTubeShare.appex'

// The Apple tools do not exist on Linux. These stand-ins do the same work on simple files: a property list is JSON, a
// debug path is a line that starts with DEBUG, and a package is one JSON file with the text of each file.
const STUBS = {
  plutil: `
    const file = args.at(-1)
    const plist = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (args[0] === '-extract') console.log(plist[args[1]])
    else if (args[0] === '-replace' && args[2] === '-string') fs.writeFileSync(file, JSON.stringify({ ...plist, [args[1]]: args[3] }))
    else process.exit(64)`,
  xcrun: `
    if (args[0] !== 'strip' || args[1] !== '-S') process.exit(64)
    fs.writeFileSync(args[2], fs.readFileSync(args[2], 'utf8').replace(/^DEBUG.*\\n/gm, ''))`,
  codesign: `
    const signature = args.at(-1) + '/signature'
    if (args[0] === '--verify') process.exit(fs.existsSync(signature) ? 0 : 1)
    if (args[0] !== '--remove-signature') process.exit(64)
    fs.rmSync(signature)`,
  ditto: `
    const [from, to] = args.slice(-2)
    if (!args.includes('-c')) fs.cpSync(from, to, { recursive: true })
    else {
      const files = fs.readdirSync(from, { recursive: true }).filter((name) => fs.statSync(from + '/' + name).isFile())
      fs.writeFileSync(to, JSON.stringify(Object.fromEntries(files.map((name) => [name, fs.readFileSync(from + '/' + name, 'utf8')]))))
    }`,
  // 07:05 UTC, to see that the leading zero goes away.
  date: `
    if (args[0] !== '-u' || args[1] !== '+%Y 1%m%d 1%H%M') process.exit(64)
    console.log('2026 11222 10705')`,
  xcodebuild: `fs.cpSync('built/PearTube.app', args[args.indexOf('-derivedDataPath') + 1] + '/Build/Products/Release-iphoneos/PearTube.app', { recursive: true })`
}

function setup(t, extraFiles = {}) {
  const root = mkdtempSync(join(tmpdir(), 'peartube-package-sh-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (name, text, mode) => {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), text, { mode })
  }
  for (const [name, code] of Object.entries(STUBS)) {
    write(
      `bin/${name}`,
      `#!${process.execPath}\nconst fs = require('node:fs')\nconst args = process.argv.slice(2)\n${code}\n`,
      0o755
    )
  }
  write('package.json', '{"version":"1.2.3"}')
  write('ios/project.mjs', '')
  copyFileSync(join(repo, 'ios/package.sh'), join(root, 'ios/package.sh'))
  // A package.sh without the check must fail on the package that it makes.
  const check = join(repo, 'ios/check-package.mjs')
  if (existsSync(check)) copyFileSync(check, join(root, 'ios/check-package.mjs'))

  const plist = {
    CFBundleIdentifier: 'com.peartube.app.dev',
    DTPlatformName: 'iphoneos',
    CFBundleVersion: '1.2.3'
  }
  for (const [bundle, binary] of [
    ['', 'PearTube'],
    [`${EXTENSION}/`, 'PearTubeShare']
  ]) {
    write(
      `built/PearTube.app/${bundle}Info.plist`,
      JSON.stringify({ ...plist, CFBundleExecutable: binary })
    )
    write(
      `built/PearTube.app/${bundle}${binary}`,
      `code\nDEBUG ${HOME}/src/${binary}.o\nmore code\n`
    )
    write(`built/PearTube.app/${bundle}embedded.mobileprovision`, 'profile')
    write(`built/PearTube.app/${bundle}signature`, 'signed')
  }
  for (const [name, text] of Object.entries(extraFiles)) write(`built/PearTube.app/${name}`, text)

  const ipa = join(root, 'ios/build/PearTube-1.2.3-ios-arm64.ipa')
  return {
    ipa,
    write,
    run: (...args) =>
      spawnSync('sh', [join(root, 'ios/package.sh'), ...args], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, HOME, PATH: `${join(root, 'bin')}:${process.env.PATH}` }
      }),
    signedApp: join(root, 'built/PearTube.app')
  }
}

for (const mode of ['a new build', 'a signed app']) {
  test(`ios/package.sh with ${mode}: no debug paths, and one new build number in the app and the extension`, (t) => {
    const { ipa, run, signedApp } = setup(t)
    const signed = mode === 'a signed app'
    const result = signed ? run(signedApp) : run()
    assert.equal(result.status, 0, result.stderr)
    assert.ok(result.stdout.trim().endsWith('/ios/build/PearTube-1.2.3-ios-arm64.ipa'))

    const files = JSON.parse(readFileSync(ipa, 'utf8'))
    for (const [bundle, binary] of [
      ['PearTube.app', 'PearTube'],
      [`PearTube.app/${EXTENSION}`, 'PearTubeShare']
    ]) {
      assert.equal(files[`${bundle}/${binary}`], 'code\nmore code\n', `${binary} is stripped`)
      assert.equal(JSON.parse(files[`${bundle}/Info.plist`]).CFBundleVersion, '2026.1222.705')
      assert.equal(files[`${bundle}/embedded.mobileprovision`], undefined)
      if (signed)
        assert.equal(files[`${bundle}/signature`], undefined, 'a broken signature must not stay')
    }
  })
}

test('ios/package.sh fails when a file holds the home path, and leaves no earlier package', (t) => {
  const { ipa, write, run } = setup(t, { 'Frameworks/addon': `code ${HOME}/addon.c` })
  write('ios/build/PearTube-1.2.3-ios-arm64.ipa', 'an earlier package')
  const result = run()
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /PearTube\.app\/Frameworks\/addon/)
  assert.equal(result.stdout, '')
  assert.ok(!existsSync(ipa), 'the earlier package could be taken for this one')
})
