import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deflateRawSync } from 'node:zlib'

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/test-tv-qr-linking-adb.mjs', import.meta.url))

// Real 172x172 QR PNG encoding peartube://pair/AAA...(64)...?m=c&pk=0123456789abcdef...(64)...
const SAMPLE_QR_URI = `peartube://pair/${'A'.repeat(64)}?m=c&pk=${'0123456789abcdef'.repeat(4)}`
const SAMPLE_QR_PNG_B64 =
  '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'

async function loadHarness() {
  assert.equal(
    existsSync(SCRIPT_PATH),
    true,
    'expected scripts/test-tv-qr-linking-adb.mjs to exist'
  )
  return import(pathToFileURL(SCRIPT_PATH).href)
}

/** Build a real minimal Android binary XML (AXML) AndroidManifest.xml with <manifest package="..."> */
function buildMinimalAxmlManifest(packageName) {
  const poolStrings = ['manifest', 'package', packageName]
  const encodedStrings = poolStrings.map((s) => {
    const u16 = Buffer.from(s, 'utf16le')
    const entry = Buffer.alloc(2 + u16.length + 2)
    entry.writeUInt16LE(s.length, 0)
    u16.copy(entry, 2)
    return entry
  })
  const offsets = []
  let cursor = 0
  for (const e of encodedStrings) {
    offsets.push(cursor)
    cursor += e.length
  }
  const stringData = Buffer.concat(encodedStrings)
  const spHeaderSize = 28
  const spStringsStart = spHeaderSize + poolStrings.length * 4
  const spChunkSize = spStringsStart + stringData.length
  const spChunk = Buffer.alloc(spChunkSize)
  spChunk.writeUInt16LE(0x0001, 0) // RES_STRING_POOL_TYPE
  spChunk.writeUInt16LE(spHeaderSize, 2)
  spChunk.writeUInt32LE(spChunkSize, 4)
  spChunk.writeUInt32LE(poolStrings.length, 8)
  spChunk.writeUInt32LE(0, 12) // styleCount
  spChunk.writeUInt32LE(0, 16) // UTF-16 flags
  spChunk.writeUInt32LE(spStringsStart, 20)
  spChunk.writeUInt32LE(0, 24)
  offsets.forEach((off, idx) => spChunk.writeUInt32LE(off, spHeaderSize + idx * 4))
  stringData.copy(spChunk, spStringsStart)

  // RES_XML_START_ELEMENT_TYPE (0x0102) for <manifest package="...">
  const elemHeaderSize = 16
  const elemExtSize = 20
  const attrSize = 20
  const elemChunkSize = elemHeaderSize + elemExtSize + attrSize
  const elemChunk = Buffer.alloc(elemChunkSize)
  elemChunk.writeUInt16LE(0x0102, 0)
  elemChunk.writeUInt16LE(elemHeaderSize, 2)
  elemChunk.writeUInt32LE(elemChunkSize, 4)
  elemChunk.writeUInt32LE(1, 8) // lineNumber
  elemChunk.writeInt32LE(-1, 12) // comment
  elemChunk.writeInt32LE(-1, 16) // ns
  elemChunk.writeInt32LE(0, 20) // nameIdx = "manifest"
  elemChunk.writeUInt16LE(20, 24) // attributeStart (from end of 16-byte header)
  elemChunk.writeUInt16LE(attrSize, 26)
  elemChunk.writeUInt16LE(1, 28) // attributeCount
  // attribute[0]: package = packageName
  const attrOff = elemHeaderSize + elemExtSize
  elemChunk.writeInt32LE(-1, attrOff) // ns
  elemChunk.writeInt32LE(1, attrOff + 4) // nameIdx = "package"
  elemChunk.writeInt32LE(2, attrOff + 8) // rawValueIdx = packageName
  elemChunk.writeUInt16LE(8, attrOff + 12) // typedValue.size
  elemChunk[attrOff + 14] = 0
  elemChunk[attrOff + 15] = 0x03 // TYPE_STRING
  elemChunk.writeInt32LE(2, attrOff + 16)

  const totalSize = 8 + spChunk.length + elemChunk.length
  const rootHeader = Buffer.alloc(8)
  rootHeader.writeUInt16LE(0x0003, 0) // RES_XML_TYPE
  rootHeader.writeUInt16LE(8, 2)
  rootHeader.writeUInt32LE(totalSize, 4)
  return Buffer.concat([rootHeader, spChunk, elemChunk])
}

/** Package a buffer as AndroidManifest.xml inside a minimal valid deflated ZIP (APK). */
function buildMinimalApk(packageName) {
  const manifest = buildMinimalAxmlManifest(packageName)
  const compressed = deflateRawSync(manifest)
  const nameBuf = Buffer.from('AndroidManifest.xml', 'utf8')

  const localHeader = Buffer.alloc(30 + nameBuf.length)
  localHeader.writeUInt32LE(0x04034b50, 0)
  localHeader.writeUInt16LE(20, 4)
  localHeader.writeUInt16LE(8, 8) // deflate
  localHeader.writeUInt32LE(compressed.length, 18)
  localHeader.writeUInt32LE(manifest.length, 22)
  localHeader.writeUInt16LE(nameBuf.length, 26)
  nameBuf.copy(localHeader, 30)

  const cdOffset = localHeader.length + compressed.length
  const cdHeader = Buffer.alloc(46 + nameBuf.length)
  cdHeader.writeUInt32LE(0x02014b50, 0)
  cdHeader.writeUInt16LE(20, 4)
  cdHeader.writeUInt16LE(20, 6)
  cdHeader.writeUInt16LE(8, 10)
  cdHeader.writeUInt32LE(compressed.length, 20)
  cdHeader.writeUInt32LE(manifest.length, 24)
  cdHeader.writeUInt16LE(nameBuf.length, 28)
  cdHeader.writeUInt32LE(0, 42)
  nameBuf.copy(cdHeader, 46)

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cdHeader.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)

  return Buffer.concat([localHeader, compressed, cdHeader, eocd])
}

test('1. --dry-run enforces local allowlist, exits 0 without invoking adb, and plans only .dev packages', async (t) => {
  const { ALLOWED_PHONE_PACKAGE, ALLOWED_TV_PACKAGE } = await loadHarness()
  const dir = mkdtempSync(join(tmpdir(), 'pt-adb-allowlist-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const allowFile = join(dir, 'lab.allowlist')
  writeFileSync(allowFile, '# Authorized lab devices\n192.0.2.10:5555\nlab-phone-02\n')

  // Fake adb on PATH that fails immediately if invoked during --dry-run.
  const fakeBin = join(dir, 'bin')
  mkdirSync(fakeBin)
  writeFileSync(join(fakeBin, 'adb'), '#!/bin/sh\necho ADB_CALLED >&2\nexit 99\n', { mode: 0o755 })
  const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` }

  const out = execFileSync(
    process.execPath,
    [SCRIPT_PATH, '--allowlist', allowFile, '--tv-serial', '192.0.2.10:5555', '--dry-run'],
    { encoding: 'utf8', env }
  )
  const plan = JSON.parse(out)
  assert.equal(plan.dryRun, true)
  assert.equal(plan.mode, 'tv-plus-headless-phone')
  assert.equal(plan.tvSerial, '192.0.2.10:5555')
  assert.equal(plan.tvPackage, ALLOWED_TV_PACKAGE)
  assert.equal(plan.phonePackage, ALLOWED_PHONE_PACKAGE)
  assert.ok(plan.steps.some((s) => s.id === 'enter-s2-qr-decode-png'))

  const twoDevOut = execFileSync(
    process.execPath,
    [
      SCRIPT_PATH,
      '--allowlist',
      allowFile,
      '--tv-serial',
      '192.0.2.10:5555',
      '--phone-serial',
      'lab-phone-02',
      '--mode',
      'two-device',
      '--dry-run'
    ],
    { encoding: 'utf8', env }
  )
  const twoDevPlan = JSON.parse(twoDevOut)
  assert.equal(twoDevPlan.mode, 'two-device')
  assert.equal(twoDevPlan.phoneSerial, 'lab-phone-02')
})

test('2. Fail-closed allowlist rejects missing allowlist, unlisted targets, missing serials, and unattended two-device mode', async () => {
  const { parseArgs } = await loadHarness()
  const cleanEnv = { PEARTUBE_LAB_ADB_ALLOWLIST: '' }

  assert.throws(() => parseArgs(['--dry-run'], cleanEnv), /Missing required --tv-serial/i)
  assert.throws(
    () => parseArgs(['--tv-serial', '192.0.2.10:5555', '--dry-run'], cleanEnv),
    /no local lab allowlist provided/i
  )
  assert.throws(
    () =>
      parseArgs(['--tv-serial', 'unauthorized-serial', '--dry-run'], {
        PEARTUBE_LAB_ADB_ALLOWLIST: '192.0.2.10:5555'
      }),
    /not listed in local lab allowlist/i
  )
  assert.throws(
    () =>
      parseArgs(
        [
          '--tv-serial',
          '192.0.2.10:5555',
          '--phone-serial',
          'unlisted-phone',
          '--mode',
          'two-device',
          '--dry-run'
        ],
        { PEARTUBE_LAB_ADB_ALLOWLIST: '192.0.2.10:5555' }
      ),
    /not listed in local lab allowlist/i
  )
  assert.throws(
    () =>
      parseArgs(
        [
          '--tv-serial',
          '192.0.2.10:5555',
          '--phone-serial',
          'lab-phone-02',
          '--mode',
          'two-device'
        ],
        { PEARTUBE_LAB_ADB_ALLOWLIST: '192.0.2.10:5555,lab-phone-02' }
      ),
    /requires --interactive/i
  )
})

test('3. APK manifest guard verifies real AndroidManifest.xml package and rejects non-.dev or corrupt APKs', async (t) => {
  const {
    ALLOWED_PHONE_PACKAGE,
    ALLOWED_TV_PACKAGE,
    assertApkMatchesDevPackage,
    assertDevPackage,
    selectDownloadedApks
  } = await loadHarness()
  const dir = mkdtempSync(join(tmpdir(), 'pt-adb-apk-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const devTvApk = join(dir, 'tv-debug.apk')
  const prodTvApk = join(dir, 'PearTubeReceiver-debug-arm64.apk') // deceptive filename!
  const devPhoneApk = join(dir, 'phone-debug.apk')
  const corruptApk = join(dir, 'corrupt.apk')

  writeFileSync(devTvApk, buildMinimalApk(ALLOWED_TV_PACKAGE))
  writeFileSync(prodTvApk, buildMinimalApk('com.peartube.receiver'))
  writeFileSync(devPhoneApk, buildMinimalApk(ALLOWED_PHONE_PACKAGE))
  writeFileSync(corruptApk, Buffer.from('not-a-zip-file'))

  assert.equal(assertApkMatchesDevPackage('tv', devTvApk).packageName, ALLOWED_TV_PACKAGE)
  assert.equal(assertApkMatchesDevPackage('phone', devPhoneApk).packageName, ALLOWED_PHONE_PACKAGE)
  assert.throws(() => assertApkMatchesDevPackage('tv', prodTvApk), /Refusing non-dev tv/i)
  assert.throws(() => assertApkMatchesDevPackage('tv', corruptApk), /Invalid APK/i)
  assert.throws(() => assertDevPackage('phone', 'com.peartube.app'), /Refusing non-dev phone/i)

  // selectDownloadedApks picks verified .dev APKs from nested CI download dirs and ignores prod APKs.
  const ciDir = join(dir, 'ci-download')
  mkdirSync(join(ciDir, 'PearTubeReceiver-debug-arm64'), { recursive: true })
  mkdirSync(join(ciDir, 'PearTube-debug-arm64'), { recursive: true })
  writeFileSync(
    join(ciDir, 'PearTubeReceiver-debug-arm64', 'receiver.apk'),
    buildMinimalApk(ALLOWED_TV_PACKAGE)
  )
  writeFileSync(
    join(ciDir, 'PearTube-debug-arm64', 'app.apk'),
    buildMinimalApk(ALLOWED_PHONE_PACKAGE)
  )
  const selected = selectDownloadedApks(ciDir, 'two-device')
  assert.ok(selected.tvApk.endsWith('receiver.apk'))
  assert.ok(selected.phoneApk.endsWith('app.apk'))

  const prodOnlyDir = join(dir, 'prod-only')
  mkdirSync(prodOnlyDir)
  writeFileSync(join(prodOnlyDir, 'prod.apk'), buildMinimalApk('com.peartube.receiver'))
  assert.throws(() => selectDownloadedApks(prodOnlyDir, 'tv-plus-headless-phone'), /No verified/i)
})

test('4. Screenshot QR decoder decodes real PNG pixels and fails closed on non-QR / non-PNG inputs', async (t) => {
  const { decodeQrFromPng, defaultQrDecoders, extractCandidateQrUri } = await loadHarness()
  const dir = mkdtempSync(join(tmpdir(), 'pt-adb-qr-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const qrPng = join(dir, 's2-qr.png')
  writeFileSync(qrPng, Buffer.from(SAMPLE_QR_PNG_B64, 'base64'))

  const notPng = join(dir, 'bad.png')
  writeFileSync(notPng, 'plain text')
  assert.throws(() => decodeQrFromPng(notPng), /not a valid PNG/i)

  // Exercise host decoder when available (macOS CoreImage/zbarimg or Linux zbarimg/cv2/pyzbar).
  const hostDecoders = defaultQrDecoders()
  let hostDecoded = null
  for (const dec of hostDecoders) {
    try {
      const val = dec.decode(qrPng, 10_000)
      if (val) {
        hostDecoded = val
        break
      }
    } catch (err) {
      void err
    }
  }
  if (hostDecoded) {
    const decoded = decodeQrFromPng(qrPng)
    assert.equal(extractCandidateQrUri(decoded), SAMPLE_QR_URI)
  }

  // Always test fail-closed behavior and valid extraction via injected decoder list (portable to minimal CI).
  assert.equal(
    extractCandidateQrUri(
      decodeQrFromPng(qrPng, { decoders: [{ name: 'stub', decode: () => SAMPLE_QR_URI }] })
    ),
    SAMPLE_QR_URI
  )
  assert.throws(
    () => decodeQrFromPng(qrPng, { decoders: [{ name: 'empty', decode: () => '' }] }),
    /Failed to decode QR code from screenshot/i
  )
  assert.equal(extractCandidateQrUri('PT-ABCD-1234'), null)
  assert.equal(extractCandidateQrUri(`peartube://pair/${'A'.repeat(64)}?m=c`), null)
})

test('5. SAS extractor and cold-restart Account S8 verifier reject guest Home, stale S5, and empty dumps', async () => {
  const { extractSasCode, verifyColdRestartXml } = await loadHarness()

  assert.equal(
    extractSasCode('<node index="2" text="4 8 1 7" content-desc="4, 8, 1, 7" />'),
    '4817'
  )
  assert.equal(extractSasCode('no sas on screen'), null)

  assert.equal(verifyColdRestartXml('').ok, false)
  assert.equal(verifyColdRestartXml('not xml').ok, false)
  assert.equal(
    verifyColdRestartXml(
      '<hierarchy><node text="Link with your phone" /><node text="Just browse" /><node text="Start a new channel" /></hierarchy>'
    ).ok,
    false
  )
  // Negative control: Guest Home with Home + Account tabs and Link TV must FAIL.
  assert.equal(
    verifyColdRestartXml(
      '<hierarchy><node text="Home" /><node text="Account" /><node text="Link TV" /></hierarchy>'
    ).ok,
    false
  )
  // Negative control: generic Home + Account tabs without opening Account S8 must FAIL.
  assert.equal(
    verifyColdRestartXml('<hierarchy><node text="Home" /><node text="Account" /></hierarchy>').ok,
    false
  )
  // Negative control: Guest Account S8 card must FAIL.
  assert.equal(
    verifyColdRestartXml(
      '<hierarchy><node text="Account &amp; TV Settings" /><node text="This TV isn&#39;t linked" /><node text="Link with your phone" /></hierarchy>'
    ).ok,
    false
  )
  // Negative control: stale S5 screen without navigating to Account S8 must FAIL.
  assert.equal(
    verifyColdRestartXml(
      '<hierarchy><node text="This TV is linked" /><node text="Continue" /></hierarchy>'
    ).ok,
    false
  )
  // Genuine linked Account S8 card must PASS.
  assert.equal(
    verifyColdRestartXml(
      '<hierarchy><node text="Account &amp; TV Settings" /><node text="Linked to Pixel Phone" /><node text="Linked" /><node text="Add Another Device" /></hierarchy>'
    ).ok,
    true
  )
})

test('6. Launcher resolver, Account bounds finder, and symlinked CLI entrypoint all behave safely', async (t) => {
  const { ALLOWED_PHONE_PACKAGE, findNodeBoundsCenter, parseResolvedLauncherComponent } =
    await loadHarness()

  // Exported launcher alias parser accepts exact .dev package alias and rejects wrong package or missing output.
  assert.equal(
    parseResolvedLauncherComponent(
      'priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true\ncom.peartube.app.dev/com.peartube.app.LauncherAlias\n',
      ALLOWED_PHONE_PACKAGE
    ),
    'com.peartube.app.dev/com.peartube.app.LauncherAlias'
  )
  assert.throws(
    () =>
      parseResolvedLauncherComponent(
        'com.peartube.app/com.peartube.app.LauncherAlias\n',
        ALLOWED_PHONE_PACKAGE
      ),
    /does not match allowed package/i
  )
  assert.throws(
    () => parseResolvedLauncherComponent('No activity found\n', ALLOWED_PHONE_PACKAGE),
    /Failed to resolve exported launcher/i
  )

  const boundsCenter = findNodeBoundsCenter(
    '<hierarchy><node text="Account" bounds="[900,20][1060,80]" /></hierarchy>',
    'Account'
  )
  assert.deepEqual(boundsCenter, { x: 980, y: 50 })

  // Invoking CLI via a symlink (like /tmp -> /private/tmp on macOS) MUST execute and fail closed on unauthorized args.
  const dir = mkdtempSync(join(tmpdir(), 'pt-adb-symlink-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const symlinkPath = join(dir, 'run-tv-e2e.mjs')
  symlinkSync(SCRIPT_PATH, symlinkPath)
  const run = spawnSync(
    process.execPath,
    [symlinkPath, '--tv-serial', 'unauthorized-tv', '--dry-run'],
    {
      encoding: 'utf8',
      env: { ...process.env, PEARTUBE_LAB_ADB_ALLOWLIST: '' }
    }
  )
  assert.notEqual(run.status, 0, 'symlinked unauthorized invocation must exit non-zero')
  assert.match(run.stderr, /no local lab allowlist provided/i)
})

test('7. Interactive two-device prompt rejects on EOF and timeout, writes failing report.json, and exits 1', async (t) => {
  const { promptOperator } = await loadHarness()
  const dir = mkdtempSync(join(tmpdir(), 'pt-adb-prompt-eof-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // (a) Direct timeout enforcement on an open stream that never sends a newline.
  const idleIn = new PassThrough()
  const sinkOut = new PassThrough()
  await assert.rejects(
    promptOperator('Press Enter: ', { timeoutMs: 40, input: idleIn, output: sinkOut }),
    /timed out after 40ms/i
  )
  idleIn.destroy()
  sinkOut.destroy()

  // (b) Subprocess regression test: two-device --interactive with stubbed lab adb + closed stdin (EOF)
  // MUST exit 1 and write report.json with ok:false and an EOF/aborted error.
  const fakeBin = join(dir, 'bin')
  const outDir = join(dir, 'out')
  const stateFile = join(dir, 'tv-step.txt')
  const qrPngFixture = join(dir, 'qr.png')
  mkdirSync(fakeBin)
  writeFileSync(qrPngFixture, Buffer.from(SAMPLE_QR_PNG_B64, 'base64'))
  writeFileSync(stateFile, 's1')

  const stubAdb = `#!/bin/sh
if [ "$1" = "-s" ]; then
  shift 2
fi
if [ "$1" = "shell" ] && [ "$2" = "cmd" ] && [ "$3" = "package" ] && [ "$4" = "resolve-activity" ]; then
  for a in "$@"; do pkg="$a"; done
  echo "priority=0 preferredOrder=0"
  echo "$pkg/$pkg.LauncherAlias"
  exit 0
fi
if [ "$1" = "shell" ] && [ "$2" = "input" ] && [ "$3" = "keyevent" ]; then
  echo "s2" > "${stateFile}"
  exit 0
fi
if [ "$1" = "exec-out" ] && [ "$2" = "uiautomator" ]; then
  step="$(cat "${stateFile}")"
  if [ "$step" = "s1" ]; then
    echo '<?xml version="1.0"?><hierarchy><node focused="true" text="Link with your phone" /></hierarchy>'
  else
    echo '<?xml version="1.0"?><hierarchy><node content-desc="QR code to link this TV with your phone" /><node text="New code" /></hierarchy>'
  fi
  exit 0
fi
if [ "$1" = "exec-out" ] && [ "$2" = "screencap" ]; then
  cat "${qrPngFixture}"
  exit 0
fi
exit 0
`
  const stubZbar = `#!/bin/sh
echo "${SAMPLE_QR_URI}"
`
  writeFileSync(join(fakeBin, 'adb'), stubAdb, { mode: 0o755 })
  writeFileSync(join(fakeBin, 'zbarimg'), stubZbar, { mode: 0o755 })

  const run = spawnSync(
    process.execPath,
    [
      SCRIPT_PATH,
      '--tv-serial',
      'lab-tv-01',
      '--phone-serial',
      'lab-phone-02',
      '--mode',
      'two-device',
      '--interactive',
      '--out-dir',
      outDir
    ],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH}`,
        PEARTUBE_LAB_ADB_ALLOWLIST: 'lab-tv-01,lab-phone-02'
      }
    }
  )

  assert.equal(run.status, 1, `expected exit code 1 on EOF, got ${run.status}: ${run.stderr}`)
  assert.match(run.stderr, /EOF|stdin closed|aborted/i)
  const reportPath = join(outDir, 'report.json')
  assert.equal(existsSync(reportPath), true, 'expected report.json to be written on prompt EOF')
  const report = JSON.parse(readFileSync(reportPath, 'utf8'))
  assert.equal(report.ok, false)
  assert.match(report.error, /EOF|stdin closed|aborted/i)
})
