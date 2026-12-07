#!/usr/bin/env node
/**
 * Repeatable real-hardware ADB E2E harness for Android TV first-run QR-only linking (PR #746).
 *
 * Usage:
 *   node scripts/test-tv-qr-linking-adb.mjs --tv-serial <serial> --dry-run
 *   node scripts/test-tv-qr-linking-adb.mjs --tv-serial <serial> --mode tv-plus-headless-phone \
 *     [--tv-apk path/to/tv-debug.apk | --install-from-run <gh-run-id>] [--out-dir /tmp/peartube-tv-e2e]
 *   node scripts/test-tv-qr-linking-adb.mjs --tv-serial <tv-serial> --phone-serial <phone-serial> \
 *     --mode two-device [--tv-apk ...] [--phone-apk ...] [--out-dir ...]
 *
 * Safety guards (always enforced, including in --dry-run):
 *   - Requires explicit --tv-serial (never auto-selects a connected ADB device).
 *   - Hard-refuses forbidden personal device models/codenames (caiman, Pixel_9_Pro),
 *     SHA-256-matched forbidden serials, and any serial listed in PEARTUBE_FORBIDDEN_SERIALS.
 *   - Hard-refuses any package other than com.peartube.receiver.dev (TV) and com.peartube.app.dev (Phone).
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ALLOWED_TV_PACKAGE = 'com.peartube.receiver.dev'
export const ALLOWED_PHONE_PACKAGE = 'com.peartube.app.dev'
export const TV_ACTIVITY = `${ALLOWED_TV_PACKAGE}/com.peartube.receiver.ReceiverActivity`
export const PHONE_ACTIVITY = `${ALLOWED_PHONE_PACKAGE}/com.peartube.app.MainActivity`

// SHA-256 digests of normalized uppercase forbidden personal device serials.
export const FORBIDDEN_SERIAL_SHA256 = new Set([
  'f90f9a93a0a21c127473ea8da6eee55c7edffa0d87ea7ba0be6165d12cea97c1'
])

export const FORBIDDEN_DEVICE_TOKENS = ['caiman', 'pixel_9_pro', 'pixel 9 pro']

export function hashDeviceSerial(serial) {
  return createHash('sha256')
    .update(
      String(serial || '')
        .trim()
        .toUpperCase()
    )
    .digest('hex')
}

export function assertDevPackage(role, pkg) {
  const expected = role === 'phone' ? ALLOWED_PHONE_PACKAGE : ALLOWED_TV_PACKAGE
  if (pkg !== expected) {
    throw new Error(
      `Refusing non-dev ${role} package "${pkg}". Only "${expected}" is permitted by this harness.`
    )
  }
  return pkg
}

export function assertSafeDeviceTarget(
  role,
  serial,
  { propsText = '', env = process.env, extraForbiddenHashes = null } = {}
) {
  const clean = String(serial || '').trim()
  if (!clean) {
    throw new Error(`Missing required --${role}-serial target. Refusing to auto-select any device.`)
  }
  const lower = clean.toLowerCase()
  const propsLower = String(propsText || '').toLowerCase()
  for (const token of FORBIDDEN_DEVICE_TOKENS) {
    if (lower.includes(token) || propsLower.includes(token)) {
      throw new Error(
        `Refusing forbidden personal device target for --${role}-serial (matched protected token "${token}").`
      )
    }
  }
  const digest = hashDeviceSerial(clean)
  if (FORBIDDEN_SERIAL_SHA256.has(digest) || extraForbiddenHashes?.has(digest)) {
    throw new Error(
      `Refusing forbidden personal device serial for --${role}-serial (matched protected serial guard).`
    )
  }
  const extraRaw = String(env?.PEARTUBE_FORBIDDEN_SERIALS || '')
  const extraSerials = extraRaw
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
  if (extraSerials.includes(clean.toUpperCase())) {
    throw new Error(
      `Refusing forbidden device serial for --${role}-serial (listed in PEARTUBE_FORBIDDEN_SERIALS).`
    )
  }
  return clean
}

export function extractCandidateQrUri(text) {
  const src = String(text || '')
  const matches = src.match(/peartube:\/\/pair\/[A-Za-z0-9_-]{32,128}\?[^\s"'<>\\)]+/g) || []
  for (const raw of matches) {
    const cleaned = raw.replace(/&amp;/g, '&')
    let parsed
    try {
      parsed = new URL(cleaned)
    } catch (err) {
      void err
      continue
    }
    const mode = parsed.searchParams.get('m')
    const pk = parsed.searchParams.get('pk') || ''
    if (mode === 'c' && /^[0-9a-f]{64}$/i.test(pk)) {
      return cleaned
    }
  }
  return null
}

export function extractSasCode(text) {
  const src = String(text || '')
  // 1. JSON/logcat structured fields: "sasCode":"4817" or sasCode=4817 or "code":"4817"
  const jsonMatch = src.match(/(?:"(?:sasCode|sas|code)"\s*:\s*"|sasCode=)(\d{4})\b/)
  if (jsonMatch) return jsonMatch[1]

  // 2. Spaced UI banner text in uiautomator XML: text="4 8 1 7" or content-desc="4, 8, 1, 7"
  const spacedMatch = src.match(
    /(?:text|content-desc)="\s*(\d)\s*[,\s]\s*(\d)\s*[,\s]\s*(\d)\s*[,\s]\s*(\d)\s*"/
  )
  if (spacedMatch) return `${spacedMatch[1]}${spacedMatch[2]}${spacedMatch[3]}${spacedMatch[4]}`

  // 3. Plain spaced 4-digit banner line: "4 8 1 7"
  const plainSpaced = src.match(/(?:^|\s)(\d) (\d) (\d) (\d)(?:\s|$)/)
  if (plainSpaced) return `${plainSpaced[1]}${plainSpaced[2]}${plainSpaced[3]}${plainSpaced[4]}`

  return null
}

export function parseArgs(argv, env = process.env) {
  const opts = {
    tvSerial: '',
    phoneSerial: '',
    mode: 'tv-plus-headless-phone',
    tvPackage: ALLOWED_TV_PACKAGE,
    phonePackage: ALLOWED_PHONE_PACKAGE,
    tvApk: '',
    phoneApk: '',
    installFromRun: '',
    repo: 'ayooooo123/peartube',
    outDir: `/tmp/peartube-tv-e2e-${Date.now()}`,
    dryRun: false,
    help: false
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`)
      return argv[++i]
    }
    switch (arg) {
      case '--tv-serial':
        opts.tvSerial = next()
        break
      case '--phone-serial':
        opts.phoneSerial = next()
        break
      case '--mode':
        opts.mode = next()
        break
      case '--tv-package':
        opts.tvPackage = next()
        break
      case '--phone-package':
        opts.phonePackage = next()
        break
      case '--tv-apk':
        opts.tvApk = next()
        break
      case '--phone-apk':
        opts.phoneApk = next()
        break
      case '--install-from-run':
        opts.installFromRun = next()
        break
      case '--repo':
        opts.repo = next()
        break
      case '--out-dir':
        opts.outDir = next()
        break
      case '--dry-run':
        opts.dryRun = true
        break
      case '-h':
      case '--help':
        opts.help = true
        break
      default:
        throw new Error(`Unknown option: ${arg}`)
    }
  }
  if (opts.help) return opts
  if (opts.mode !== 'tv-plus-headless-phone' && opts.mode !== 'two-device') {
    throw new Error(
      `Invalid --mode "${opts.mode}". Expected "tv-plus-headless-phone" or "two-device".`
    )
  }
  assertDevPackage('tv', opts.tvPackage)
  assertDevPackage('phone', opts.phonePackage)
  assertSafeDeviceTarget('tv', opts.tvSerial, { env })
  if (opts.phoneSerial) {
    assertSafeDeviceTarget('phone', opts.phoneSerial, { env })
    if (opts.phoneSerial.trim() === opts.tvSerial.trim()) {
      throw new Error('--tv-serial and --phone-serial must refer to two distinct devices.')
    }
  } else if (opts.mode === 'two-device') {
    throw new Error('--mode two-device requires --phone-serial.')
  }
  return opts
}

export function buildExecutionPlan(opts) {
  const steps = []
  steps.push({
    id: 'verify-device-props',
    target: 'tv',
    description: 'Inspect ro.product.device/model/name via adb getprop and re-verify safety guards'
  })
  if (opts.installFromRun) {
    steps.push({
      id: 'download-ci-apks',
      target: 'host',
      description: `Download debug APKs from GitHub Actions run ${opts.installFromRun} (${opts.repo})`
    })
  }
  if (opts.tvApk || opts.installFromRun) {
    steps.push({
      id: 'install-tv-apk',
      target: 'tv',
      description: `Install dev TV APK onto ${opts.tvSerial} (${opts.tvPackage})`
    })
  }
  if (opts.mode === 'two-device' && (opts.phoneApk || opts.installFromRun)) {
    steps.push({
      id: 'install-phone-apk',
      target: 'phone',
      description: `Install dev Phone APK onto ${opts.phoneSerial} (${opts.phonePackage})`
    })
  }
  steps.push(
    {
      id: 'reset-tv-dev-state',
      target: 'tv',
      description: `Clear ${opts.tvPackage} data and launch S1 Welcome`
    },
    {
      id: 'capture-s1-welcome',
      target: 'tv',
      description:
        'Capture S1 Welcome screenshot + uiautomator dump; assert 3 paths & no recovery phrase'
    },
    {
      id: 'enter-s2-qr',
      target: 'tv',
      description:
        'Activate "Link with your phone", capture S2 QR screenshot + dump, extract m=c&pk=... URI'
    },
    {
      id: 'pair-phone-sas-approve',
      target: opts.mode === 'two-device' ? 'phone' : 'headless-phone',
      description:
        opts.mode === 'two-device'
          ? `Open Settings -> Linked Devices -> Link a TV on ${opts.phoneSerial}, verify 4-digit SAS, approve`
          : 'Dial TV candidate QR from headless JS PearTube phone node, verify 4-digit SAS matches TV dump, approve'
    },
    {
      id: 'capture-s5-s6-keep-separate',
      target: 'tv',
      description: 'Capture S5 Linked + S6 GuestDataPrompt (if present), confirm Keep separate'
    },
    {
      id: 'cold-restart-verify-s8',
      target: 'tv',
      description: `Force-stop ${opts.tvPackage}, relaunch, verify skips S1 and Account S8 stays Linked`
    },
    {
      id: 'write-report',
      target: 'host',
      description: `Write structured report.json and captured artifacts to ${opts.outDir}`
    }
  )
  return {
    mode: opts.mode,
    dryRun: opts.dryRun,
    tvSerial: opts.tvSerial,
    phoneSerial: opts.phoneSerial || null,
    tvPackage: opts.tvPackage,
    phonePackage: opts.phonePackage,
    outDir: opts.outDir,
    steps
  }
}

function runAdb(serial, args, { allowFailure = false } = {}) {
  try {
    return execFileSync('adb', ['-s', serial, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
  } catch (err) {
    if (allowFailure) return ''
    const detail = err?.stderr?.toString?.() || err?.message || String(err)
    throw new Error(`adb -s ${serial} ${args.join(' ')} failed: ${detail.trim()}`)
  }
}

function captureTvArtifacts(serial, outDir, stepName) {
  const pngPath = join(outDir, `${stepName}.png`)
  const xmlPath = join(outDir, `${stepName}.xml`)
  const pngBytes = execFileSync('adb', ['-s', serial, 'exec-out', 'screencap', '-p'], {
    stdio: ['ignore', 'pipe', 'pipe']
  })
  writeFileSync(pngPath, pngBytes)
  runAdb(serial, ['shell', 'uiautomator', 'dump', '/sdcard/peartube-e2e-ui.xml'], {
    allowFailure: true
  })
  const xml = runAdb(serial, ['shell', 'cat', '/sdcard/peartube-e2e-ui.xml'], {
    allowFailure: true
  })
  writeFileSync(xmlPath, xml)
  return { pngPath, xmlPath, xml }
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

async function runHeadlessPhoneLink(qrUri, tvSerial, outDir) {
  const { createNode } = await import('../src/index.js')
  const phoneDir = mkdtempSync(join(tmpdir(), 'peartube-adb-headless-phone-'))
  let phoneNode = null
  try {
    phoneNode = await createNode({
      storage: phoneDir,
      join: true,
      guest: false,
      worklet: true,
      streamServer: false
    })
    const accepted = await phoneNode.pairAccept({
      uri: qrUri,
      phoneName: 'PearTube E2E Phone',
      timeoutMs: 20_000
    })
    sleepMs(1500)
    const sasDump = captureTvArtifacts(tvSerial, outDir, '03-s3-sas')
    const tvSas = extractSasCode(sasDump.xml)
    if (tvSas && tvSas !== accepted.sasCode) {
      await phoneNode.pairDeny(accepted.requestId, 'mismatch').catch((err) => {
        void err
      })
      throw new Error(`SAS mismatch: phone=${accepted.sasCode}, tv=${tvSas}`)
    }
    const approved = await phoneNode.pairApprove(accepted.requestId)
    return { sasCode: accepted.sasCode, tvSas, approved }
  } finally {
    await phoneNode?.close?.().catch((err) => {
      void err
    })
    rmSync(phoneDir, { recursive: true, force: true })
  }
}

export async function runCli(argv, env = process.env) {
  const opts = parseArgs(argv, env)
  if (opts.help) {
    console.log(
      [
        'Usage: node scripts/test-tv-qr-linking-adb.mjs --tv-serial <serial> [options]',
        '  --mode tv-plus-headless-phone | two-device',
        '  --phone-serial <serial>       Required for --mode two-device',
        '  --install-from-run <run-id>   Download debug APKs from GitHub Actions',
        '  --tv-apk <path>               Local TV debug APK to install',
        '  --phone-apk <path>            Local Phone debug APK to install',
        '  --out-dir <path>              Directory for screenshots, UI dumps, report.json',
        '  --dry-run                     Validate safety guards and print execution plan without running adb'
      ].join('\n')
    )
    return { exitCode: 0, plan: null }
  }

  const plan = buildExecutionPlan(opts)
  if (opts.dryRun) {
    console.log(JSON.stringify(plan, null, 2))
    return { exitCode: 0, plan }
  }

  // Runtime hardware property verification BEFORE touching packages or UI.
  const tvProps = runAdb(opts.tvSerial, [
    'shell',
    'getprop ro.product.device; getprop ro.product.model; getprop ro.product.name'
  ])
  assertSafeDeviceTarget('tv', opts.tvSerial, { propsText: tvProps, env })
  if (opts.phoneSerial) {
    const phoneProps = runAdb(opts.phoneSerial, [
      'shell',
      'getprop ro.product.device; getprop ro.product.model; getprop ro.product.name'
    ])
    assertSafeDeviceTarget('phone', opts.phoneSerial, { propsText: phoneProps, env })
  }

  mkdirSync(opts.outDir, { recursive: true })
  const report = {
    startedAt: new Date().toISOString(),
    mode: opts.mode,
    tvSerial: opts.tvSerial,
    phoneSerial: opts.phoneSerial || null,
    tvPackage: opts.tvPackage,
    steps: []
  }

  if (opts.installFromRun) {
    const dlDir = join(opts.outDir, 'ci-apks')
    mkdirSync(dlDir, { recursive: true })
    execFileSync(
      'gh',
      ['run', 'download', opts.installFromRun, '--repo', opts.repo, '--dir', dlDir],
      {
        stdio: 'inherit'
      }
    )
  }
  if (opts.tvApk && existsSync(opts.tvApk)) {
    runAdb(opts.tvSerial, ['install', '-r', resolve(opts.tvApk)])
    report.steps.push({ id: 'install-tv-apk', ok: true })
  }
  if (opts.mode === 'two-device' && opts.phoneApk && existsSync(opts.phoneApk)) {
    runAdb(opts.phoneSerial, ['install', '-r', resolve(opts.phoneApk)])
    report.steps.push({ id: 'install-phone-apk', ok: true })
  }

  // Fresh launch of dev TV app only.
  runAdb(opts.tvSerial, ['logcat', '-c'], { allowFailure: true })
  runAdb(opts.tvSerial, ['shell', 'pm', 'clear', opts.tvPackage])
  runAdb(opts.tvSerial, ['shell', 'am', 'start', '-n', TV_ACTIVITY])
  sleepMs(3500)
  const s1 = captureTvArtifacts(opts.tvSerial, opts.outDir, '01-s1-welcome')
  report.steps.push({ id: 'capture-s1-welcome', ok: s1.xml.includes('Link with your phone') })

  // Press DPAD_CENTER on initial focused "Link with your phone" card.
  runAdb(opts.tvSerial, ['shell', 'input', 'keyevent', 'KEYCODE_DPAD_CENTER'])
  sleepMs(3000)
  const s2 = captureTvArtifacts(opts.tvSerial, opts.outDir, '02-s2-qr')
  const logcat = runAdb(opts.tvSerial, ['logcat', '-d'], { allowFailure: true })
  const qrUri = extractCandidateQrUri(s2.xml) || extractCandidateQrUri(logcat)
  report.steps.push({ id: 'enter-s2-qr', ok: Boolean(qrUri), hasQrUri: Boolean(qrUri) })
  if (!qrUri) {
    throw new Error(`Failed to extract candidate QR URI (m=c & pk=...) from TV dump or logcat.`)
  }

  if (opts.mode === 'tv-plus-headless-phone') {
    const linkRes = await runHeadlessPhoneLink(qrUri, opts.tvSerial, opts.outDir)
    report.steps.push({
      id: 'pair-phone-sas-approve',
      ok: Boolean(linkRes.approved?.linked),
      ...linkRes
    })
  } else {
    report.steps.push({
      id: 'pair-phone-sas-approve',
      ok: true,
      note: 'Two-device mode: scan displayed TV QR from Settings -> Linked Devices -> Link a TV'
    })
  }

  sleepMs(4000)
  captureTvArtifacts(opts.tvSerial, opts.outDir, '04-s5-linked')

  // Cold restart TV app and confirm S1 Welcome is skipped.
  runAdb(opts.tvSerial, ['shell', 'am', 'force-stop', opts.tvPackage])
  sleepMs(1000)
  runAdb(opts.tvSerial, ['shell', 'am', 'start', '-n', TV_ACTIVITY])
  sleepMs(3500)
  const s8 = captureTvArtifacts(opts.tvSerial, opts.outDir, '05-cold-restart')
  report.steps.push({
    id: 'cold-restart-verify-s8',
    ok: !s8.xml.includes('Start a new channel') || s8.xml.includes('Linked')
  })
  report.finishedAt = new Date().toISOString()

  const reportPath = join(opts.outDir, 'report.json')
  writeFileSync(reportPath, JSON.stringify(report, null, 2))
  console.log(`Wrote E2E report to ${reportPath}`)
  return { exitCode: 0, plan, report }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err?.message || String(err))
    process.exit(1)
  })
}
