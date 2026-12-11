#!/usr/bin/env node
// Automated Pixel 5a Android staging & smoke gate.
// Hard-refuses Pixel 9 Pro (4B061FDAP0001Q / caiman / Pixel 9) and never wipes user data.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as nodeFs from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const ALLOWED_DEVICE = 'barbet'
const BLOCKED_RE = [/4b061fdap0001q/i, /caiman/i, /pixel[\s_-]?9/i]
const FORBIDDEN_SHELL = [
  /\bpm\s+(?:clear|uninstall)\b/i,
  /\bmonkey\b/i,
  /\brm\s+[^\n]*\/data\/(?:data|user)\b/i
]
const FFI_SPECS = [
  ['arm64-v8a', 'lib/arm64-v8a/libpeartube_native_ffi.so', ['android-arm64', 'android-arm64-dev']],
  ['armeabi-v7a', 'lib/armeabi-v7a/libpeartube_native_ffi.so', ['android-armv7']]
]
const FATAL_RULES = [
  ['FATAL EXCEPTION', /FATAL EXCEPTION/],
  ['AndroidRuntime: E', /(?:AndroidRuntime:\s*E\b|\bE[\s/]+AndroidRuntime\b)/],
  ['ForegroundServiceDidNotStartInTimeException', /ForegroundServiceDidNotStartInTimeException/],
  ['UnsatisfiedLinkError', /UnsatisfiedLinkError/],
  ['SIGSEGV', /\bSIGSEGV\b/],
  ['SIGABRT', /\bSIGABRT\b/]
]

export class SafetyRefusalError extends Error {
  constructor(message) {
    super(message)
    this.name = 'SafetyRefusalError'
  }
}

export const isBlockedIdentity = (v) => Boolean(v) && BLOCKED_RE.some((re) => re.test(String(v)))

export function assertTargetAllowed(fields) {
  for (const [k, v] of Object.entries(fields)) {
    if (isBlockedIdentity(v)) throw new SafetyRefusalError(`Refused (${k}=${v}): Pixel 9 Pro`)
  }
}

export function assertSafeAdbArgs(serial, adbArgs) {
  assertTargetAllowed({ serial })
  if (!Array.isArray(adbArgs) || !adbArgs.length) throw new SafetyRefusalError('Empty adb command')
  const cmd = String(adbArgs[0]).toLowerCase()
  if (cmd === 'uninstall') throw new SafetyRefusalError(`Refused adb ${adbArgs.join(' ')}`)
  if (cmd === 'install' && !adbArgs.includes('-r')) throw new SafetyRefusalError('Need install -r')
  const sh = cmd === 'shell' ? adbArgs.slice(1).join(' ') : ''
  if (sh && FORBIDDEN_SHELL.some((re) => re.test(sh)))
    throw new SafetyRefusalError(`Refused: ${sh}`)
}

export function parseAdbDevices(stdout) {
  const re =
    /^(.+?)\s+(device|offline|unauthorized|authorizing|recovery|sideload|no permissions)(?:\s+(.*))?$/
  const out = []
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const m = raw.trim().match(re)
    if (!m || raw.startsWith('List of devices') || raw.startsWith('*')) continue
    const p = {}
    for (const tok of (m[3] || '').split(/\s+/)) {
      const i = tok.indexOf(':')
      if (i > 0) p[tok.slice(0, i)] = tok.slice(i + 1)
    }
    const { product = '', model = '', device = '' } = p
    out.push({ serial: m[1].trim(), state: m[2], product, model, device })
  }
  return out
}

function defaultExec(cmd, args, opts = {}) {
  const bin = opts.encoding === null
  const cfg = { encoding: bin ? null : 'utf8', input: opts.input, maxBuffer: 64 << 20 }
  const r = spawnSync(cmd, args, { ...cfg, timeout: 120000 })
  const empty = bin ? Buffer.alloc(0) : ''
  const [stdout, stderr] = [r.stdout ?? empty, r.stderr ?? empty]
  return { status: r.status ?? 1, stdout, stderr, error: r.error || null }
}

const defaultDeps = () => ({
  exec: defaultExec,
  fs: nodeFs,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  env: process.env,
  homedir
})

export function createSafeAdbRunner(deps) {
  return (serial, adbArgs, opts = {}) => {
    if (serial) {
      assertSafeAdbArgs(serial, adbArgs)
      return deps.exec('adb', ['-s', serial, ...adbArgs], opts)
    }
    if (adbArgs[0] !== 'devices') throw new SafetyRefusalError('Refused adb without serial')
    return deps.exec('adb', adbArgs, opts)
  }
}

const isBlockedEntry = (d) => [d.serial, d.device, d.product, d.model].some(isBlockedIdentity)
const isPixel5aEntry = (d) =>
  d.device.toLowerCase() === ALLOWED_DEVICE ||
  d.product.toLowerCase() === ALLOWED_DEVICE ||
  /pixel[\s_-]?5a/i.test(d.model)

export function resolveAndVerifyTarget({ serial: requested, runAdb }) {
  if (requested) assertTargetAllowed({ serial: requested })
  const listRes = runAdb(null, ['devices', '-l'])
  if (listRes.status !== 0)
    throw new Error(`adb devices -l failed: ${String(listRes.stderr).trim()}`)
  const all = parseAdbDevices(listRes.stdout)
  let serial = requested || ''
  if (serial) {
    const listed = all.find((d) => d.serial === serial)
    if (listed) {
      assertTargetAllowed(listed)
      if (listed.state !== 'device') throw new Error(`Target ${serial} offline (${listed.state})`)
    }
  } else {
    const online = all.filter((d) => d.state === 'device')
    const safe = online.filter((d) => !isBlockedEntry(d) && isPixel5aEntry(d))
    if (!safe.length) {
      if (online.some(isBlockedEntry)) throw new SafetyRefusalError('Only Pixel 9 Pro connected')
      throw new Error('No connected Pixel 5a (barbet) device found')
    }
    if (safe.length > 1)
      throw new Error(`Multiple Pixel 5a: ${safe.map((d) => d.serial).join(', ')}`)
    serial = safe[0].serial
  }
  const propCmd =
    'getprop ro.product.device; echo ---; getprop ro.product.model; echo ---; getprop ro.serialno'
  const propRes = runAdb(serial, ['shell', propCmd])
  if (propRes.status !== 0) throw new Error(`Failed reading props on ${serial}`)
  const [device = '', model = '', hardwareSerial = ''] = String(propRes.stdout)
    .split('---')
    .map((s) => s.trim())
  assertTargetAllowed({ serial, device, model, hardwareSerial })
  if (device.toLowerCase() !== ALLOWED_DEVICE) {
    throw new SafetyRefusalError(
      `Refused ${serial}: expected ${ALLOWED_DEVICE}, got ${device || '(empty)'}`
    )
  }
  return { serial, device, model, hardwareSerial }
}

export function readZipMap(buf, matchFn) {
  if (buf.length < 22) throw new Error('Invalid APK/ZIP: file too small')
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (eocd < 0 || eocd + 22 > buf.length) throw new Error('Invalid APK/ZIP: EOCD not found')
  const count = buf.readUInt16LE(eocd + 10)
  const cdOff = buf.readUInt32LE(eocd + 16)
  if (count === 0xffff || cdOff === 0xffffffff) return null
  const out = new Map()
  for (let i = 0, c = cdOff; i < count; i++) {
    if (c + 46 > buf.length || buf.readUInt32LE(c) !== 0x02014b50) throw new Error('Corrupt ZIP')
    const nLen = buf.readUInt16LE(c + 28)
    const name = buf.toString('utf8', c + 46, c + 46 + nLen)
    const [method, compSize, off] = [
      buf.readUInt16LE(c + 10),
      buf.readUInt32LE(c + 20),
      buf.readUInt32LE(c + 42)
    ]
    c += 46 + nLen + buf.readUInt16LE(c + 30) + buf.readUInt16LE(c + 32)
    if (!matchFn(name)) continue
    if (off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50) {
      throw new Error(`Bad ZIP: ${name}`)
    }
    const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28)
    const slice = buf.subarray(start, start + compSize)
    if (method === 0) out.set(name, Buffer.from(slice))
    else if (method === 8) out.set(name, inflateRawSync(slice))
    else throw new Error(`Unsupported ZIP method ${method}`)
  }
  return out
}

function findApksigner(deps) {
  const direct = deps.exec('apksigner', ['--version'])
  if (!direct.error && direct.status === 0) return 'apksigner'
  const h = deps.homedir()
  const roots = [deps.env.ANDROID_HOME, deps.env.ANDROID_SDK_ROOT, join(h, 'Library/Android/sdk')]
  for (const root of [...roots, join(h, 'Android/Sdk')].filter(Boolean)) {
    const bt = join(root, 'build-tools')
    if (!deps.fs.existsSync(bt)) continue
    const cmp = (a, b) => b.localeCompare(a, undefined, { numeric: true })
    const vers = deps.fs.readdirSync(bt).sort(cmp)
    const ver = vers.find((v) => deps.fs.existsSync(join(bt, v, 'apksigner')))
    if (ver) return join(bt, ver, 'apksigner')
  }
  return null
}

function parseSignerSha256(text) {
  const m1 = text.match(/Signer #1 certificate SHA-256 digest:\s*([0-9a-fA-F]{64})/i)
  if (m1) return m1[1].toLowerCase()
  const m2 = text.match(/SHA256:\s*([0-9a-fA-F:]{64,95})/i)
  const clean = m2 ? m2[1].replace(/:/g, '').toLowerCase() : ''
  return /^[0-9a-f]{64}$/.test(clean) ? clean : null
}

export function verifyApkSigner(apkPath, deps = defaultDeps()) {
  const mk = (tool, sha, error, dn = null) => ({
    passed: Boolean(sha) && !error,
    tool,
    signerSha256: sha,
    signerDn: dn,
    error
  })
  const fail = (tool, msg) => mk(tool, null, msg)
  const bin = findApksigner(deps)
  if (bin) {
    const r = deps.exec(bin, ['verify', '--print-certs', apkPath])
    const out = `${r.stdout}\n${r.stderr}`
    const sha = !r.error && r.status === 0 ? parseSignerSha256(out) : null
    const dn = out.match(/Signer #1 certificate DN:\s*(.+)/i)?.[1]?.trim() || null
    const msg = out.trim() || 'APK signature could not be cryptographically verified via apksigner'
    return sha ? mk('apksigner', sha, null, dn) : fail('apksigner', msg)
  }
  const js = deps.exec('jarsigner', ['-verify', '-strict', apkPath])
  const jsOut = `${js.stdout}\n${js.stderr}`
  if (js.error || js.status !== 0 || /\bjar is unsigned\b/i.test(jsOut)) {
    const why = js.error
      ? `jarsigner unavailable: ${js.error.message}`
      : jsOut.trim() || `exit ${js.status}`
    const msg = `APK signature could not be cryptographically verified (apksigner unavailable; ${why})`
    return fail('jarsigner', msg)
  }
  const kt = deps.exec('keytool', ['-printcert', '-jarfile', apkPath])
  const ktOut = `${kt.stdout}\n${kt.stderr}`
  const ktSha = !kt.error && kt.status === 0 ? parseSignerSha256(ktOut) : null
  if (!ktSha) {
    const why = kt.error ? kt.error.message : ktOut.trim() || `exit ${kt.status}`
    const msg = `APK signature verified by jarsigner, but certificate SHA-256 unreadable: ${why}`
    return fail('jarsigner+keytool', msg)
  }
  return mk('jarsigner+keytool', ktSha, null, ktOut.match(/Owner:\s*(.+)/i)?.[1]?.trim() || null)
}

export function verifyApkArtifact({ apkPath, expectEngine, nativeLockPath }, deps) {
  if (!deps.fs.existsSync(apkPath)) {
    return { passed: false, signer: null, ffi: null, errors: [`APK not found: ${apkPath}`] }
  }
  const buf = deps.fs.readFileSync(apkPath)
  const ffiPaths = new Set(FFI_SPECS.map((s) => s[1]))
  const zipMap = readZipMap(buf, (name) => ffiPaths.has(name))
  const signer = verifyApkSigner(apkPath, deps)
  const lock = JSON.parse(deps.fs.readFileSync(nativeLockPath, 'utf8'))
  const assets = lock !== null && typeof lock === 'object' ? lock.assets || {} : {}
  const libs = []
  const errors = signer.passed ? [] : [`APK signer check failed: ${signer.error}`]
  for (const [abi, path, lockKeys] of FFI_SPECS) {
    let bytes = zipMap ? zipMap.get(path) || null : null
    if (!zipMap) {
      const u = deps.exec('unzip', ['-p', apkPath, path], { encoding: null })
      if (u.status === 0 && u.stdout.length > 0) bytes = u.stdout
    }
    if (!bytes) continue
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const allowed = lockKeys.map((k) => [k, assets[k]?.sha256?.toLowerCase()]).filter(([, s]) => s)
    const matched = allowed.find(([, s]) => s === sha256)
    const matchedLockKey = matched?.[0] || null
    libs.push({ abi, entry: path, sizeBytes: bytes.length, sha256, matchedLockKey })
    if (expectEngine === 'rust' && !matched) {
      const exp = allowed.map(([k, s]) => `${k}=${s}`).join(', ')
      errors.push(`FFI SHA-256 mismatch for ${path}: got ${sha256}, expected [${exp}]`)
    }
  }
  if (expectEngine === 'rust' && !libs.length) errors.push('No libpeartube_native_ffi.so in APK')
  if (expectEngine === 'js' && libs.length) errors.push('Unexpected Rust FFI in JS APK')
  const ffi = { present: libs.length > 0, libraries: libs }
  const nativeLockRelease = lock.release || null
  return { passed: !errors.length, apkPath, expectEngine, nativeLockRelease, signer, ffi, errors }
}

export function parsePackageMetadata(text) {
  const s = String(text || '')
  const vc = !s.trim() || /Unable to find package/i.test(s) ? null : s.match(/versionCode=(\d+)/)
  if (!vc) return { installed: false, versionName: null, versionCode: null, lastUpdateTime: null }
  const f = (re) => s.match(re)?.[1]?.trim() || null
  const debuggable = /flags=\[[^\]]*\bDEBUGGABLE\b[^\]]*\]/.test(s)
  return {
    installed: true,
    versionCode: Number(vc[1]),
    versionName: f(/versionName=([^\s]+)/),
    lastUpdateTime: f(/lastUpdateTime=([^\r\n]+)/),
    firstInstallTime: f(/firstInstallTime=([^\r\n]+)/),
    debuggable
  }
}

export function parseResolvedActivity(stdout) {
  const lines = String(stdout || '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i].trim()
    if (/^[a-zA-Z0-9._]+\/[a-zA-Z0-9._$]+$/.test(t)) return t
  }
  return null
}

export function scanLogcatForFatals(logcatText) {
  const lines = String(logcatText || '').split(/\r?\n/)
  const hits = []
  for (let i = 0; i < lines.length; i++) {
    const match = FATAL_RULES.find(([, re]) => re.test(lines[i]))
    if (!match) continue
    const snippet = lines.slice(Math.max(0, i - 1), Math.min(lines.length, i + 8)).join('\n')
    hits.push({ rule: match[0], lineNumber: i + 1, line: lines[i].trim(), snippet })
  }
  return hits
}

export function parseDiskstatsSnapshot(diskstatsText, packageName) {
  const s = String(diskstatsText || '')
  const arr = (label) => {
    const m = s.match(new RegExp(`${label}:\\s*(\\[[^\\r\\n]*\\])`))
    if (!m) return null
    try {
      return JSON.parse(m[1])
    } catch {
      return null
    }
  }
  const names = arr('Package Names')
  const i = Array.isArray(names) ? names.indexOf(packageName) : -1
  const at = (k) => (i >= 0 ? (arr(k)?.[i] ?? null) : null)
  const dataFree = s.match(/Data-Free:\s*([^\r\n]+)/)?.[1]?.trim() || null
  return {
    dataFree,
    appSizeBytes: at('App Sizes'),
    userDataBytes: at('App Data Sizes'),
    cacheBytes: at('Cache Sizes')
  }
}

export function parseActivityState(activitiesText, packageName) {
  const esc = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(
    `(?:topResumedActivity|mResumedActivity|ResumedActivity|mFocusedApp).*${esc}`
  )
  const matchedLines = String(activitiesText || '')
    .split(/\r?\n/)
    .filter((l) => re.test(l))
    .map((l) => l.trim())
  return { resumed: matchedLines.length > 0, matchedLines }
}

export async function runSmokeGate(options, rawDeps = {}) {
  const deps = { ...defaultDeps(), ...rawDeps }
  const pkg = options.packageName || 'com.peartube.app'
  if (!/^[a-zA-Z0-9._]+$/.test(pkg)) throw new Error(`Invalid package: ${pkg}`)
  const waitSeconds = options.waitSeconds ?? 12
  const mode = options.apkPath ? 'install-and-smoke' : 'audit-installed'
  const runAdb = createSafeAdbRunner(deps)
  const [checked, notChecked, failures, checks] = [[], [], [], {}]
  const target = resolveAndVerifyTarget({ serial: options.serial, runAdb })
  const run = (args) => runAdb(target.serial, args)
  const sh = (...args) => run(['shell', ...args])
  const base = {
    schemaVersion: 1,
    mode,
    packageName: pkg,
    target,
    checked,
    notChecked,
    checks,
    failures
  }
  const finish = () => ({ ...base, passed: !failures.length, timestamp: new Date().toISOString() })
  const rec = (name, res, err) => {
    checks[name] = res
    checked.push(name)
    if (!res.passed && err) failures.push(err)
    return res.passed
  }

  rec('deviceTarget', { passed: true, ...target })
  if (options.apkPath) {
    const nativeLockPath = options.nativeLockPath || join(REPO_ROOT, 'native.lock')
    const expectEngine = options.expectEngine || 'rust'
    const apk = verifyApkArtifact({ apkPath: options.apkPath, expectEngine, nativeLockPath }, deps)
    rec('apkVerification', apk)
    if (!apk.passed) return (failures.push(...apk.errors), finish())
    const inst = run(['install', '-r', options.apkPath])
    const output = `${inst.stdout}\n${inst.stderr}`.trim()
    const passed = inst.status === 0 && !/\bFailure\b/i.test(output)
    const instCheck = { passed, command: 'install -r', output }
    if (!rec('apkInstall', instCheck, `install -r failed: ${output}`)) return finish()
  } else {
    notChecked.push('apkVerification (audit-installed mode)', 'apkInstall (audit-installed mode)')
  }

  const pkgDump = sh('dumpsys', 'package', pkg)
  const pkgMeta = parsePackageMetadata(pkgDump.stdout)
  const metaCheck = { passed: pkgDump.status === 0 && pkgMeta.installed, ...pkgMeta }
  if (!rec('packageMetadata', metaCheck, `${pkg} not installed`)) return finish()

  const resolved = sh(
    `cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${pkg}`
  )
  const component = parseResolvedActivity(resolved.stdout)
  if (resolved.status !== 0 || !component) {
    rec('launchAndLiveness', { passed: false, error: 'Unresolved launcher' }, 'Unresolved launcher')
    return finish()
  }

  run(['logcat', '-c'])
  const launch = sh('am', 'start', '-W', '-n', component)
  const launchOk = launch.status === 0 && !/Error:/i.test(`${launch.stdout}\n${launch.stderr}`)
  await deps.sleep(waitSeconds * 1000)

  const pidRes = sh('pidof', pkg)
  const pids = String(pidRes.stdout || '').match(/\d+/g) || []
  const alive = pidRes.status === 0 && pids.length > 0
  const launchOutput = String(launch.stdout || '').trim()
  rec('launchAndLiveness', {
    passed: launchOk && alive,
    component,
    waitSeconds,
    pids,
    launchOutput
  })
  if (!launchOk) failures.push(`am start failed: ${String(launch.stderr || launch.stdout).trim()}`)
  if (!alive) failures.push(`Process ${pkg} not alive after ${waitSeconds}s`)

  const hits = scanLogcatForFatals(run(['logcat', '-d']).stdout)
  const logRes = { passed: !hits.length, hitCount: hits.length, hits: hits.slice(0, 10) }
  rec('logcatFatal', logRes, `Fatal logcat crash (${hits.map((h) => h.rule).join(', ')})`)

  const actRes = sh('dumpsys', 'activity', 'activities')
  const actState = parseActivityState(actRes.stdout, pkg)
  rec(
    'activityState',
    { passed: actRes.status === 0 && actState.resumed, ...actState },
    `Not resumed`
  )

  const diskRes = sh('dumpsys', 'diskstats')
  let runAsStatus = 'skipped-non-debuggable'
  let runAsKb = null
  if (pkgMeta.debuggable) {
    const du = sh('run-as', pkg, 'du', '-sk', '.')
    runAsStatus = du.status === 0 ? 'ok' : 'permission-denied'
    const kb = du.status === 0 ? String(du.stdout).match(/\d+/) : null
    if (kb) runAsKb = Number(kb[0])
  }
  const disk = parseDiskstatsSnapshot(diskRes.stdout, pkg)
  rec(
    'storageSnapshot',
    { passed: diskRes.status === 0, ...disk, runAsStatus, runAsKb },
    'diskstats failed'
  )
  return finish()
}

export function parseCliArgs(argv) {
  const opts = {
    auditInstalled: false,
    expectEngine: 'rust',
    packageName: 'com.peartube.app',
    waitSeconds: 12,
    help: false
  }
  const allowed = new Set(
    'serial,apk,expect-engine,native-lock,package,wait-seconds,json-out'.split(',')
  )
  const alias = { apk: 'apkPath', package: 'packageName' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') opts.help = true
    else if (a === '--audit-installed') opts.auditInstalled = true
    else if (a.startsWith('--') && allowed.has(a.slice(2))) {
      const raw = a.slice(2)
      const key = alias[raw] || raw.replace(/-([a-z])/g, (_, c) => c.toUpperCase())
      opts[key] = raw === 'wait-seconds' ? Number(argv[++i]) : argv[++i]
    } else throw new Error(`Unknown argument: ${a}`)
  }
  opts.nativeLockPath = opts.nativeLockPath || join(REPO_ROOT, 'native.lock')
  return opts
}

function writeJson(path, data) {
  if (!path) return
  nodeFs.mkdirSync(dirname(resolve(path)), { recursive: true })
  nodeFs.writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

async function main() {
  let jsonOut = null
  try {
    const opts = parseCliArgs(process.argv.slice(2))
    jsonOut = opts.jsonOut || null
    if (opts.help)
      return console.log(
        'Usage: pixel5a-smoke.mjs (--apk <path> | --audit-installed) [--serial <id>] [--expect-engine rust|js] [--wait-seconds 12] [--json-out <path>]'
      )
    if (Boolean(opts.apkPath) === Boolean(opts.auditInstalled))
      throw new Error('Specify --apk or --audit-installed')
    if (opts.expectEngine !== 'rust' && opts.expectEngine !== 'js')
      throw new Error(`Invalid engine: ${opts.expectEngine}`)
    if (!Number.isFinite(opts.waitSeconds) || opts.waitSeconds < 0)
      throw new Error('Invalid --wait-seconds')
    const r = await runSmokeGate(opts)
    writeJson(jsonOut, r)
    const {
      packageMetadata: m,
      launchAndLiveness: l,
      activityState: a,
      storageSnapshot: s
    } = r.checks
    const out = [
      `pixel5a-smoke: ${r.passed ? 'PASS' : 'FAIL'} (${r.mode}) ${r.target.serial} (${r.target.device})`,
      m?.installed &&
        `  pkg=${r.packageName} v${m.versionName}(${m.versionCode}) updated=${m.lastUpdateTime}`,
      l && `  pids=[${(l.pids || []).join(',')}] resumed=${Boolean(a?.resumed)}`,
      s && `  userDataBytes=${s.userDataBytes} cacheBytes=${s.cacheBytes} runAs=${s.runAsStatus}`
    ]
    console.log(out.filter(Boolean).join('\n'))
    for (const f of r.failures) console.error(`  failure: ${f}`)
    process.exit(r.passed ? 0 : 1)
  } catch (err) {
    const refused = err instanceof SafetyRefusalError
    const error = err.message
    const errReport = { schemaVersion: 1, passed: false, refused, error, failures: [error] }
    writeJson(jsonOut, { ...errReport, timestamp: new Date().toISOString() })
    console.error(`pixel5a-smoke: ERROR: ${error}`)
    process.exit(refused ? 2 : 1)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
