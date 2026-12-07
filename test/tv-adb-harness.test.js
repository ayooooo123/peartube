import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/test-tv-qr-linking-adb.mjs', import.meta.url))

async function loadHarness() {
  assert.equal(
    existsSync(SCRIPT_PATH),
    true,
    'expected scripts/test-tv-qr-linking-adb.mjs to exist'
  )
  return import(pathToFileURL(SCRIPT_PATH).href)
}

test('1. --dry-run exits 0 without invoking adb and plans only .dev packages', async () => {
  const { ALLOWED_PHONE_PACKAGE, ALLOWED_TV_PACKAGE } = await loadHarness()
  const out = execFileSync(
    process.execPath,
    [SCRIPT_PATH, '--tv-serial', 'emulator-test-tv-01', '--dry-run'],
    { encoding: 'utf8' }
  )
  const plan = JSON.parse(out)
  assert.equal(plan.dryRun, true)
  assert.equal(plan.mode, 'tv-plus-headless-phone')
  assert.equal(plan.tvSerial, 'emulator-test-tv-01')
  assert.equal(plan.tvPackage, ALLOWED_TV_PACKAGE)
  assert.equal(plan.phonePackage, ALLOWED_PHONE_PACKAGE)
  assert.ok(plan.steps.some((s) => s.id === 'verify-device-props'))
  assert.ok(plan.steps.some((s) => s.id === 'cold-restart-verify-s8'))

  const twoDevOut = execFileSync(
    process.execPath,
    [
      SCRIPT_PATH,
      '--tv-serial',
      'lab-tv-01',
      '--phone-serial',
      'lab-phone-02',
      '--mode',
      'two-device',
      '--dry-run'
    ],
    { encoding: 'utf8' }
  )
  const twoDevPlan = JSON.parse(twoDevOut)
  assert.equal(twoDevPlan.mode, 'two-device')
  assert.equal(twoDevPlan.phoneSerial, 'lab-phone-02')
})

test('2. Safety guards refuse missing --tv-serial, forbidden personal models/hashes, and env blocklist', async () => {
  const { FORBIDDEN_SERIAL_SHA256, assertSafeDeviceTarget, hashDeviceSerial, parseArgs } =
    await loadHarness()
  assert.throws(() => parseArgs(['--dry-run'], {}), /Missing required --tv-serial/i)
  assert.throws(
    () => parseArgs(['--tv-serial', 'lab-tv-01', '--mode', 'two-device', '--dry-run'], {}),
    /requires --phone-serial/i
  )
  assert.throws(
    () =>
      parseArgs(
        ['--tv-serial', 'same-serial', '--phone-serial', 'same-serial', '--mode', 'two-device'],
        {}
      ),
    /two distinct devices/i
  )

  // Forbidden personal device codename/model tokens in serial or getprop output.
  assert.throws(
    () => assertSafeDeviceTarget('tv', 'caiman-device-01'),
    /forbidden personal device/i
  )
  assert.throws(() => assertSafeDeviceTarget('phone', 'Pixel_9_Pro'), /forbidden personal device/i)
  assert.throws(
    () =>
      assertSafeDeviceTarget('phone', 'generic-serial', {
        propsText: 'caiman\nPixel 9 Pro\ncaiman\n'
      }),
    /forbidden personal device/i
  )

  // Protected SHA-256 serial guard set is non-empty and rejects matching digests.
  assert.ok(FORBIDDEN_SERIAL_SHA256.size >= 1)
  const syntheticSerial = 'PROTECTED-SYNTH-SERIAL-99'
  const syntheticSet = new Set([hashDeviceSerial(syntheticSerial)])
  assert.throws(
    () => assertSafeDeviceTarget('phone', syntheticSerial, { extraForbiddenHashes: syntheticSet }),
    /protected serial guard/i
  )

  // Environment-configured blocklist guard.
  assert.throws(
    () =>
      assertSafeDeviceTarget('tv', 'MY-PERSONAL-DEVICE', {
        env: { PEARTUBE_FORBIDDEN_SERIALS: 'OTHER-1, my-personal-device' }
      }),
    /PEARTUBE_FORBIDDEN_SERIALS/i
  )
})

test('3. Package guard refuses any non-.dev package for TV and phone', async () => {
  const { assertDevPackage, parseArgs } = await loadHarness()
  assert.equal(assertDevPackage('tv', 'com.peartube.receiver.dev'), 'com.peartube.receiver.dev')
  assert.equal(assertDevPackage('phone', 'com.peartube.app.dev'), 'com.peartube.app.dev')

  assert.throws(() => assertDevPackage('tv', 'com.peartube.receiver'), /Refusing non-dev tv/i)
  assert.throws(
    () => assertDevPackage('tv', 'com.peartube.receiver.release'),
    /Refusing non-dev tv/i
  )
  assert.throws(() => assertDevPackage('phone', 'com.peartube.app'), /Refusing non-dev phone/i)
  assert.throws(
    () =>
      parseArgs(['--tv-serial', 'lab-tv-01', '--tv-package', 'com.peartube.receiver', '--dry-run']),
    /Refusing non-dev tv/i
  )
})

test('4. QR URI extractor accepts valid pk-pinned m=c URIs and rejects short codes / missing pk', async () => {
  const { extractCandidateQrUri } = await loadHarness()
  const token = 'A'.repeat(64)
  const pk = '0123456789abcdef'.repeat(4)
  const validUri = `peartube://pair/${token}?m=c&pk=${pk}&lan=192.168.1.42%3A49737`

  const xmlDump = `<node text="Link" content-desc="${validUri.replace(/&/g, '&amp;')}" />`
  assert.equal(extractCandidateQrUri(xmlDump), validUri)

  const noisyLog = `I PearTubeTV: pairStart ready uri=${validUri} ttl=300000`
  assert.equal(extractCandidateQrUri(noisyLog), validUri)

  assert.equal(extractCandidateQrUri('PT-ABCD-1234'), null)
  assert.equal(extractCandidateQrUri(`peartube://pair/${token}?m=c`), null)
  assert.equal(extractCandidateQrUri(`peartube://pair/${token}?pk=${pk}`), null)
  assert.equal(extractCandidateQrUri(`peartube://pair/${token}?m=c&pk=shorthex`), null)
})

test('5. SAS extractor parses 4-digit codes from UI XML dumps and structured logs', async () => {
  const { extractSasCode } = await loadHarness()
  assert.equal(
    extractSasCode('<node index="2" text="4 8 1 7" content-desc="4, 8, 1, 7" />'),
    '4817'
  )
  assert.equal(extractSasCode('{"type":"sas","code":"0935","phoneName":"Pixel"}'), '0935')
  assert.equal(extractSasCode('PairEvent sasCode=7391 sessionId=abc'), '7391')
  assert.equal(extractSasCode('no sas code on welcome screen'), null)
})
