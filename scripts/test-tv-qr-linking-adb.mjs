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
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  ALLOWED_PHONE_PACKAGE,
  ALLOWED_TV_PACKAGE,
  assertAllowlistedDevice,
  assertApkMatchesDevPackage,
  assertDevPackage,
  buildExecutionPlan,
  decodeQrFromPng,
  extractCandidateQrUri,
  extractSasCode,
  findNodeBoundsCenter,
  loadAllowlist,
  parseResolvedLauncherComponent,
  selectDownloadedApks,
  verifyColdRestartXml
} from './lib/tv-adb-inspect.mjs'

export * from './lib/tv-adb-inspect.mjs'

const DEFAULT_ADB_TIMEOUT_MS = 15_000
const INSTALL_ADB_TIMEOUT_MS = 90_000
const DEFAULT_PROMPT_TIMEOUT_MS = 180_000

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
    promptTimeoutMs: DEFAULT_PROMPT_TIMEOUT_MS,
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
      case '--prompt-timeout-ms': {
        const ms = Number(next())
        if (!Number.isFinite(ms) || ms <= 0) {
          throw new Error('--prompt-timeout-ms must be a positive number of milliseconds.')
        }
        opts.promptTimeoutMs = ms
        break
      }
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

function resolveLauncherComponent(serial, pkg) {
  const out = runAdb(serial, [
    'shell',
    'cmd',
    'package',
    'resolve-activity',
    '--brief',
    '-a',
    'android.intent.action.MAIN',
    '-c',
    'android.intent.category.LAUNCHER',
    pkg
  ])
  return parseResolvedLauncherComponent(out, pkg)
}

export function promptOperator(
  question,
  { timeoutMs = DEFAULT_PROMPT_TIMEOUT_MS, input = process.stdin, output = process.stdout } = {}
) {
  if (!input || input.readableEnded || input.destroyed) {
    return Promise.reject(new Error('Operator prompt aborted: stdin closed (EOF)'))
  }
  return new Promise((resolvePrompt, rejectPrompt) => {
    let settled = false
    const rl = createInterface({ input, output })
    const finish = (err, answer = '') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rl.removeListener('close', onEof)
      input.removeListener('end', onEof)
      rl.close()
      if (err) rejectPrompt(err)
      else resolvePrompt(answer)
    }
    const onEof = () => finish(new Error('Operator prompt aborted: stdin closed (EOF)'))
    const timer = setTimeout(
      () => finish(new Error(`Operator prompt timed out after ${timeoutMs}ms`)),
      timeoutMs
    )
    rl.once('close', onEof)
    input.once('end', onEof)
    rl.question(question, (answer) => finish(null, answer))
  })
}

async function openTvAccountScreen(tvSerial, outDir) {
  const { xml: homeXml } = await pollUi(
    tvSerial,
    (xml) => {
      if (!xml.includes('<hierarchy')) return false
      if (xml.includes('Start a new channel') && xml.includes('Just browse')) {
        throw new Error('Cold restart regressed to S1 Welcome screen')
      }
      return (
        xml.includes('Account &amp; TV Settings') ||
        xml.includes('Account & TV Settings') ||
        xml.includes('Account')
      )
    },
    { timeoutMs: 25_000, label: 'post-restart TV navigation UI' }
  )
  if (homeXml.includes('Account &amp; TV Settings') || homeXml.includes('Account & TV Settings')) {
    return captureArtifacts(tvSerial, outDir, '06-cold-restart-account')
  }
  const center = findNodeBoundsCenter(homeXml, 'Account')
  if (center) {
    runAdb(tvSerial, ['shell', 'input', 'tap', String(center.x), String(center.y)])
  } else {
    for (let i = 0; i < 8; i++) {
      runAdb(tvSerial, ['shell', 'input', 'keyevent', 'KEYCODE_DPAD_RIGHT'])
      const stepXml = dumpUiXml(tvSerial)
      if (
        stepXml.includes('Account &amp; TV Settings') ||
        stepXml.includes('Account & TV Settings')
      ) {
        break
      }
    }
    runAdb(tvSerial, ['shell', 'input', 'keyevent', 'KEYCODE_DPAD_CENTER'])
  }
  await pollUi(
    tvSerial,
    (xml) => xml.includes('Account &amp; TV Settings') || xml.includes('Account & TV Settings'),
    { timeoutMs: 15_000, label: 'TV Account S8 screen after cold restart' }
  )
  return captureArtifacts(tvSerial, outDir, '06-cold-restart-account')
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

    const tvComponent = resolveLauncherComponent(opts.tvSerial, opts.tvPackage)
    runAdb(opts.tvSerial, ['shell', 'pm', 'clear', opts.tvPackage])
    runAdb(opts.tvSerial, ['shell', 'am', 'start', '-n', tvComponent])
    await pollUi(
      opts.tvSerial,
      (xml) => xml.includes('Link with your phone') && xml.includes('focused="true"'),
      { timeoutMs: 20_000, label: 'S1 Welcome screen with initial focus' }
    )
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
      const phoneComponent = resolveLauncherComponent(opts.phoneSerial, opts.phonePackage)
      runAdb(opts.phoneSerial, ['shell', 'am', 'start', '-n', phoneComponent])
      await promptOperator(
        'Open Settings -> Linked Devices -> Link a TV on the phone, scan the TV QR, and STOP on the 4-digit SAS confirmation screen (do NOT tap Link TV yet). Press Enter once both devices show the 4-digit numbers: ',
        { timeoutMs: opts.promptTimeoutMs }
      )
      const { matched: tvSas } = await pollUi(opts.tvSerial, (xml) => extractSasCode(xml), {
        timeoutMs: 20_000,
        label: 'observed TV SAS during two-device scan'
      })
      const { matched: phoneSas } = await pollUi(opts.phoneSerial, (xml) => extractSasCode(xml), {
        timeoutMs: 20_000,
        label: 'observed Phone SAS during two-device scan'
      })
      captureArtifacts(opts.tvSerial, opts.outDir, '03-s3-sas-tv')
      captureArtifacts(opts.phoneSerial, opts.outDir, '03-s3-sas-phone')
      if (tvSas !== phoneSas) {
        throw new Error(`Two-device SAS mismatch: tv=${tvSas}, phone=${phoneSas}`)
      }
      await promptOperator(
        `Observed matching SAS ${tvSas} on TV and phone. Tap "Link TV" on the phone now, then press Enter: `,
        { timeoutMs: opts.promptTimeoutMs }
      )
      report.steps.push({ id: 'pair-verify-sas-approve', ok: true, tvSas, phoneSas })
    }

    await pollUi(
      opts.tvSerial,
      (xml) => xml.includes('This TV is linked') && xml.includes('focused="true"'),
      { timeoutMs: 30_000, label: 'S5 Linked screen with initial focus' }
    )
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
    runAdb(opts.tvSerial, ['shell', 'am', 'start', '-n', tvComponent])
    const accountArtifacts = await openTvAccountScreen(opts.tvSerial, opts.outDir)
    const coldCheck = verifyColdRestartXml(accountArtifacts.xml)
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

function isDirectCliInvocation() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
  } catch (err) {
    void err
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

if (isDirectCliInvocation()) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err?.message || String(err))
    process.exit(1)
  })
}
