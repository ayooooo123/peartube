#!/usr/bin/env node
/**
 * Repeatable real-hardware ADB E2E harness for Android TV first-run QR-only linking (PR #746).
 *
 * Usage:
 *   PEARTUBE_LAB_ADB_ALLOWLIST=192.0.2.10:5555 \
 *     node scripts/test-tv-qr-linking-adb.mjs --tv-serial 192.0.2.10:5555 --dry-run
 *   node scripts/test-tv-qr-linking-adb.mjs --allowlist ./lab-devices.txt --tv-serial <tv> \
 *     --mode tv-plus-headless-phone [--tv-apk path/to/tv-debug.apk | --install-from-run <gh-run-id>]
 *   node scripts/test-tv-qr-linking-adb.mjs --allowlist ./lab-devices.txt --tv-serial <tv> \
 *     --phone-serial <phone> --mode two-device --interactive [--tv-apk ...] [--phone-apk ...]
 *
 * Safety guards (enforced BEFORE any adb/gh command, including in --dry-run):
 *   - Fail-closed local allowlist via --allowlist <file> and/or PEARTUBE_LAB_ADB_ALLOWLIST.
 *   - Strict .dev package & APK AndroidManifest.xml verification before adb install -r.
 *   - App-scoped collection only: no global logcat -c, no /sdcard UI dump writes.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALLOWED_PHONE_PACKAGE,
  ALLOWED_TV_PACKAGE,
  assertApkMatchesDevPackage,
  assertDevPackage,
  decodeQrFromPng,
  defaultQrDecoders,
  extractCandidateQrUri,
  extractSasCode,
  readApkPackageName,
  selectDownloadedApks,
  verifyColdRestartXml
} from './lib/tv-adb-inspect.mjs'

export {
  ALLOWED_PHONE_PACKAGE,
  ALLOWED_TV_PACKAGE,
  assertApkMatchesDevPackage,
  assertDevPackage,
  decodeQrFromPng,
  defaultQrDecoders,
  extractCandidateQrUri,
  extractSasCode,
  readApkPackageName,
  selectDownloadedApks,
  verifyColdRestartXml
}

export const TV_ACTIVITY = `${ALLOWED_TV_PACKAGE}/com.peartube.receiver.ReceiverActivity`
export const PHONE_ACTIVITY = `${ALLOWED_PHONE_PACKAGE}/com.peartube.app.MainActivity`

const DEFAULT_ADB_TIMEOUT_MS = 15_000
const INSTALL_ADB_TIMEOUT_MS = 90_000

export function loadAllowlist({ allowlistPath = '', env = process.env } = {}) {
  const entries = new Set()
  const addTokens = (raw) => {
    for (const line of String(raw || '').split(/\r?\n/)) {
      const stripped = line.replace(/#.*/, '').trim()
      if (!stripped) continue
      for (const token of stripped.split(',')) {
        const clean = token.trim()
        if (clean) entries.add(clean)
      }
    }
  }
  if (allowlistPath) {
    const resolved = resolve(allowlistPath)
    if (!existsSync(resolved)) throw new Error(`Allowlist file not found: ${resolved}`)
    addTokens(readFileSync(resolved, 'utf8'))
  }
  if (env?.PEARTUBE_LAB_ADB_ALLOWLIST) addTokens(env.PEARTUBE_LAB_ADB_ALLOWLIST)
  return entries
}

export function assertAllowlistedDevice(role, serial, allowlist) {
  const clean = String(serial || '').trim()
  if (!clean) {
    throw new Error(`Missing required --${role}-serial target. Refusing to auto-select any device.`)
  }
  if (!allowlist || allowlist.size === 0) {
    throw new Error(
      'Refusing to touch any device: no local lab allowlist provided. Pass --allowlist <path> or set PEARTUBE_LAB_ADB_ALLOWLIST.'
    )
  }
  if (!allowlist.has(clean)) {
    throw new Error(
      `Refusing unauthorized --${role}-serial "${clean}": not listed in local lab allowlist.`
    )
  }
  return clean
}

export function parseArgs(argv, env = process.env) {
  const opts = {
    tvSerial: '',
    phoneSerial: '',
    allowlistPath: '',
    mode: 'tv-plus-headless-phone',
    tvPackage: ALLOWED_TV_PACKAGE,
    phonePackage: ALLOWED_PHONE_PACKAGE,
    tvApk: '',
    phoneApk: '',
    installFromRun: '',
    repo: 'ayooooo123/peartube',
    outDir: `/tmp/peartube-tv-e2e-${Date.now()}`,
    dryRun: false,
    interactive: false,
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
      case '--allowlist':
        opts.allowlistPath = next()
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
      case '--interactive':
        opts.interactive = true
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
  const allowlist = loadAllowlist({ allowlistPath: opts.allowlistPath, env })
  assertAllowlistedDevice('tv', opts.tvSerial, allowlist)
  if (opts.phoneSerial) {
    assertAllowlistedDevice('phone', opts.phoneSerial, allowlist)
    if (opts.phoneSerial.trim() === opts.tvSerial.trim()) {
      throw new Error('--tv-serial and --phone-serial must refer to two distinct devices.')
    }
  } else if (opts.mode === 'two-device') {
    throw new Error('--mode two-device requires --phone-serial.')
  }
  if (opts.mode === 'two-device' && !opts.dryRun && !opts.interactive) {
    throw new Error(
      '--mode two-device requires --interactive for physical camera scan (use --mode tv-plus-headless-phone for unattended linking).'
    )
  }
  if (opts.tvApk) assertApkMatchesDevPackage('tv', opts.tvApk)
  if (opts.phoneApk) assertApkMatchesDevPackage('phone', opts.phoneApk)
  return opts
}

export function buildExecutionPlan(opts) {
  const steps = []
  if (opts.installFromRun) {
    steps.push({
      id: 'download-and-verify-ci-apks',
      target: 'host',
      description: `Download debug APKs from run ${opts.installFromRun} (${opts.repo}) and verify AndroidManifest.xml package names`
    })
  }
  if (opts.tvApk || opts.installFromRun) {
    steps.push({
      id: 'install-tv-apk',
      target: 'tv',
      description: `Verify manifest=${opts.tvPackage} and install TV APK onto allowlisted ${opts.tvSerial}`
    })
  }
  if (opts.mode === 'two-device' && (opts.phoneApk || opts.installFromRun)) {
    steps.push({
      id: 'install-phone-apk',
      target: 'phone',
      description: `Verify manifest=${opts.phonePackage} and install Phone APK onto allowlisted ${opts.phoneSerial}`
    })
  }
  steps.push(
    {
      id: 'reset-tv-dev-state',
      target: 'tv',
      description: `Clear ${opts.tvPackage} app data and launch S1 Welcome`
    },
    {
      id: 'capture-s1-welcome',
      target: 'tv',
      description: 'Poll uiautomator /dev/tty for S1 Welcome and capture screenshot'
    },
    {
      id: 'enter-s2-qr-decode-png',
      target: 'tv',
      description:
        'Open S2 QR screen, capture PNG screenshot, decode pk-pinned m=c URI from PNG on host'
    },
    {
      id: 'pair-verify-sas-approve',
      target: opts.mode === 'two-device' ? 'phone' : 'headless-phone',
      description:
        opts.mode === 'two-device'
          ? `Open ${opts.phonePackage} on ${opts.phoneSerial}, require observed matching 4-digit SAS on TV and phone, wait for S5 Linked`
          : 'Dial decoded TV QR from headless JS phone node, require observed matching 4-digit TV SAS before approving'
    },
    {
      id: 'verify-s5-and-cold-restart',
      target: 'tv',
      description: `Wait for S5 Linked, force-stop ${opts.tvPackage}, relaunch, require non-empty XML skipping S1 and verify Linked UI`
    },
    {
      id: 'write-report',
      target: 'host',
      description: `Write report.json and app-scoped diagnostics to ${opts.outDir}`
    }
  )
  return {
    mode: opts.mode,
    dryRun: opts.dryRun,
    interactive: opts.interactive,
    tvSerial: opts.tvSerial,
    phoneSerial: opts.phoneSerial || null,
    tvPackage: opts.tvPackage,
    phonePackage: opts.phonePackage,
    outDir: opts.outDir,
    steps
  }
}

function runAdb(serial, args, { allowFailure = false, timeoutMs = DEFAULT_ADB_TIMEOUT_MS } = {}) {
  try {
    return execFileSync('adb', ['-s', serial, ...args], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
  } catch (err) {
    if (allowFailure) return ''
    const detail = err?.stderr?.toString?.() || err?.message || String(err)
    throw new Error(`adb -s ${serial} ${args.join(' ')} failed: ${detail.trim()}`)
  }
}

function dumpUiXml(serial) {
  const raw = runAdb(serial, ['exec-out', 'uiautomator', 'dump', '/dev/tty'], {
    allowFailure: true,
    timeoutMs: DEFAULT_ADB_TIMEOUT_MS
  })
  const start = raw.indexOf('<?xml')
  const end = raw.lastIndexOf('</hierarchy>')
  if (start >= 0 && end >= start) return raw.slice(start, end + '</hierarchy>'.length)
  return ''
}

function captureArtifacts(serial, outDir, stepName) {
  const pngPath = join(outDir, `${stepName}.png`)
  const xmlPath = join(outDir, `${stepName}.xml`)
  const pngBytes = execFileSync('adb', ['-s', serial, 'exec-out', 'screencap', '-p'], {
    timeout: DEFAULT_ADB_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  writeFileSync(pngPath, pngBytes)
  const xml = dumpUiXml(serial)
  writeFileSync(xmlPath, xml)
  return { pngPath, xmlPath, xml }
}

function captureAppScopedLogcat(serial, pkg, outDir, name) {
  const pid = runAdb(serial, ['shell', 'pidof', '-s', pkg], { allowFailure: true })
  if (!/^\d+$/.test(pid)) return ''
  const log = runAdb(serial, ['logcat', `--pid=${pid}`, '-d', '-t', '200'], { allowFailure: true })
  if (log) writeFileSync(join(outDir, `${name}-pid${pid}.log`), log)
  return log
}

async function pollUi(
  serial,
  predicate,
  { timeoutMs = 20_000, intervalMs = 500, label = 'UI state' }
) {
  const deadline = Date.now() + timeoutMs
  let lastXml = ''
  while (Date.now() < deadline) {
    lastXml = dumpUiXml(serial)
    const matched = predicate(lastXml)
    if (matched) return { xml: lastXml, matched }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`Timed out waiting for ${label} on ${serial} after ${timeoutMs}ms`)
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
    const { matched: tvSas } = await pollUi(tvSerial, (xml) => extractSasCode(xml), {
      timeoutMs: 20_000,
      label: 'observed 4-digit SAS on TV'
    })
    captureArtifacts(tvSerial, outDir, '03-s3-sas')
    if (tvSas !== accepted.sasCode) {
      await phoneNode.pairDeny(accepted.requestId, 'mismatch').catch((err) => {
        void err
      })
      throw new Error(`Observed SAS mismatch: phone=${accepted.sasCode}, tv=${tvSas}`)
    }
    const approved = await phoneNode.pairApprove(accepted.requestId)
    if (!approved?.linked) {
      throw new Error(`pairApprove did not report linked=true: ${JSON.stringify(approved)}`)
    }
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
        'Usage: node scripts/test-tv-qr-linking-adb.mjs --tv-serial <serial> --allowlist <file> [options]',
        '  --allowlist <path>            Local file of authorized lab ADB serials/targets (or PEARTUBE_LAB_ADB_ALLOWLIST)',
        '  --mode tv-plus-headless-phone | two-device',
        '  --phone-serial <serial>       Required for --mode two-device (must also be in allowlist)',
        '  --interactive                 Required for --mode two-device physical camera scan',
        '  --install-from-run <run-id>   Download and manifest-verify debug APKs from GitHub Actions',
        '  --tv-apk <path>               Local TV debug APK (manifest must be com.peartube.receiver.dev)',
        '  --phone-apk <path>            Local Phone debug APK (manifest must be com.peartube.app.dev)',
        '  --out-dir <path>              Output directory for screenshots, XML dumps, app-scoped logs, report.json',
        '  --dry-run                     Validate allowlist, APK manifests, and print plan without running adb'
      ].join('\n')
    )
    return { exitCode: 0, plan: null }
  }
  const plan = buildExecutionPlan(opts)
  if (opts.dryRun) {
    console.log(JSON.stringify(plan, null, 2))
    return { exitCode: 0, plan }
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

  let tvApkToInstall = opts.tvApk ? resolve(opts.tvApk) : null
  let phoneApkToInstall = opts.phoneApk ? resolve(opts.phoneApk) : null

  try {
    if (opts.installFromRun) {
      const dlDir = join(opts.outDir, 'ci-apks')
      mkdirSync(dlDir, { recursive: true })
      execFileSync(
        'gh',
        ['run', 'download', opts.installFromRun, '--repo', opts.repo, '--dir', dlDir],
        { stdio: 'inherit', timeout: INSTALL_ADB_TIMEOUT_MS }
      )
      const selected = selectDownloadedApks(dlDir, opts.mode)
      if (!tvApkToInstall) tvApkToInstall = selected.tvApk
      if (!phoneApkToInstall && selected.phoneApk) phoneApkToInstall = selected.phoneApk
      report.steps.push({
        id: 'download-and-verify-ci-apks',
        ok: true,
        tvApkToInstall,
        phoneApkToInstall
      })
    }
    if (tvApkToInstall) {
      assertApkMatchesDevPackage('tv', tvApkToInstall)
      runAdb(opts.tvSerial, ['install', '-r', tvApkToInstall], {
        timeoutMs: INSTALL_ADB_TIMEOUT_MS
      })
      report.steps.push({ id: 'install-tv-apk', ok: true, apk: tvApkToInstall })
    }
    if (opts.mode === 'two-device' && phoneApkToInstall) {
      assertApkMatchesDevPackage('phone', phoneApkToInstall)
      runAdb(opts.phoneSerial, ['install', '-r', phoneApkToInstall], {
        timeoutMs: INSTALL_ADB_TIMEOUT_MS
      })
      report.steps.push({ id: 'install-phone-apk', ok: true, apk: phoneApkToInstall })
    }

    runAdb(opts.tvSerial, ['shell', 'pm', 'clear', opts.tvPackage])
    runAdb(opts.tvSerial, ['shell', 'am', 'start', '-n', TV_ACTIVITY])
    await pollUi(opts.tvSerial, (xml) => xml.includes('Link with your phone'), {
      timeoutMs: 20_000,
      label: 'S1 Welcome screen'
    })
    captureArtifacts(opts.tvSerial, opts.outDir, '01-s1-welcome')
    report.steps.push({ id: 'capture-s1-welcome', ok: true })

    runAdb(opts.tvSerial, ['shell', 'input', 'keyevent', 'KEYCODE_DPAD_CENTER'])
    await pollUi(
      opts.tvSerial,
      (xml) => xml.includes('QR code to link this TV with your phone') && xml.includes('New code'),
      { timeoutMs: 20_000, label: 'S2 QR screen' }
    )
    const s2 = captureArtifacts(opts.tvSerial, opts.outDir, '02-s2-qr')
    const decodedQr = decodeQrFromPng(s2.pngPath)
    const qrUri = extractCandidateQrUri(decodedQr)
    if (!qrUri) {
      throw new Error(`Decoded screenshot QR is not a valid pk-pinned m=c URI: ${decodedQr}`)
    }
    report.steps.push({ id: 'enter-s2-qr-decode-png', ok: true })

    if (opts.mode === 'tv-plus-headless-phone') {
      const linkRes = await runHeadlessPhoneLink(qrUri, opts.tvSerial, opts.outDir)
      report.steps.push({ id: 'pair-verify-sas-approve', ok: true, ...linkRes })
    } else {
      runAdb(opts.phoneSerial, ['shell', 'am', 'start', '-n', PHONE_ACTIVITY])
      console.log(
        'Scan the TV QR from phone Settings -> Linked Devices -> Link a TV and confirm SAS.'
      )
      const { matched: tvSas } = await pollUi(opts.tvSerial, (xml) => extractSasCode(xml), {
        timeoutMs: 90_000,
        label: 'observed TV SAS during two-device scan'
      })
      const { matched: phoneSas } = await pollUi(opts.phoneSerial, (xml) => extractSasCode(xml), {
        timeoutMs: 20_000,
        label: 'observed Phone SAS during two-device scan'
      })
      if (tvSas !== phoneSas) {
        throw new Error(`Two-device SAS mismatch: tv=${tvSas}, phone=${phoneSas}`)
      }
      report.steps.push({ id: 'pair-verify-sas-approve', ok: true, tvSas, phoneSas })
    }

    await pollUi(opts.tvSerial, (xml) => xml.includes('This TV is linked'), {
      timeoutMs: 30_000,
      label: 'S5 Linked screen'
    })
    captureArtifacts(opts.tvSerial, opts.outDir, '04-s5-linked')

    runAdb(opts.tvSerial, ['shell', 'input', 'keyevent', 'KEYCODE_DPAD_CENTER'])
    await new Promise((r) => setTimeout(r, 1500))
    const afterS5Xml = dumpUiXml(opts.tvSerial)
    if (afterS5Xml.includes('Bring over what you watched?')) {
      captureArtifacts(opts.tvSerial, opts.outDir, '05-s6-guest-prompt')
      runAdb(opts.tvSerial, ['shell', 'input', 'keyevent', 'KEYCODE_DPAD_CENTER'])
      await new Promise((r) => setTimeout(r, 1500))
    }

    runAdb(opts.tvSerial, ['shell', 'am', 'force-stop', opts.tvPackage])
    runAdb(opts.tvSerial, ['shell', 'am', 'start', '-n', TV_ACTIVITY])
    const { xml: postRestartXml } = await pollUi(
      opts.tvSerial,
      (xml) => verifyColdRestartXml(xml).ok,
      { timeoutMs: 25_000, label: 'post-restart Linked home/account UI' }
    )
    const coldCheck = verifyColdRestartXml(postRestartXml)
    captureArtifacts(opts.tvSerial, opts.outDir, '06-cold-restart')
    if (!coldCheck.ok) throw new Error(`Cold restart verification failed: ${coldCheck.reason}`)
    report.steps.push({ id: 'verify-s5-and-cold-restart', ok: true })
    report.ok = true
  } catch (err) {
    report.ok = false
    report.error = err?.message || String(err)
    captureAppScopedLogcat(opts.tvSerial, opts.tvPackage, opts.outDir, 'tv-failure')
    throw err
  } finally {
    report.finishedAt = new Date().toISOString()
    writeFileSync(join(opts.outDir, 'report.json'), JSON.stringify(report, null, 2))
  }

  return { exitCode: 0, plan, report }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err?.message || String(err))
    process.exit(1)
  })
}
