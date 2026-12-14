#!/usr/bin/env node
// One command for the PearTube state machines, by area and lane:
//
//   npm run e2e:sm                                 engine + jvm lanes, every area
//   npm run e2e:sm -- --area=acquire,storage       only those areas
//   npm run e2e:sm -- --lane=engine --runtime=rust the engine flows against the Rust relay
//   npm run e2e:sm -- --lane=device --serial=<adb serial> [--relay=http://<relay>:8174]
//   npm run e2e:sm -- --list                       print the area map and exit
//
// Lanes:
// - engine: test/state-machines/*.e2e.js. Real relays on a local HyperDHT testnet, driven over the loopback HTTP API
//   that the apps call, with a loopback media source. No device, no network. --runtime=js|rust|both.
// - jvm:    the Robolectric state tests of android/app and android/tv for the selected areas (Gradle, Android SDK).
// - device: the existing phone harnesses android/e2e.mjs and android/e2e-full-app.mjs on the -Ppeartube.e2e APK.
//           Runs only when named, and only on the --serial device.
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

// Each area names its engine flows and the JVM test classes that hold its Android state machines.
const AREAS = {
  acquire: {
    engine: ['acquire.e2e.js'],
    app: [
      'AcquisitionAndShareTest',
      'SmartAcquireTest',
      'YouTubeAudioAcquireTest',
      'ListenLibraryTest'
    ],
    tv: []
  },
  playback: {
    engine: ['playback.e2e.js'],
    app: [
      'PlaybackContinuityTest',
      'StreamRecoveryTest',
      'PipActionsTest',
      'PipLifecyclePolicyTest',
      'MiniPlayerAndPipUpgradesTest',
      'MediaPlaybackServiceContractTest',
      'ResumeSeekControllerTest',
      'AudioStreamCacheTest'
    ],
    tv: []
  },
  storage: {
    engine: ['storage.e2e.js'],
    app: ['StorageReclaimAndCacheTest', 'StorageInspectTotalsGuardTest', 'LibraryCatalogTest'],
    tv: []
  },
  account: {
    engine: ['account.e2e.js'],
    app: [
      'VaultEnrollmentTest',
      'VaultLockPolicyTest',
      'VaultStatusTest',
      'PairingAndSyncModelTest',
      'SealedPersonalStoreTest'
    ],
    tv: ['TvChapterVaultLockTest']
  },
  discover: {
    engine: ['discover.e2e.js'],
    app: ['DiscoverApiTest', 'DiscoverVideoModelTest', 'CreatorsShelvesTest', 'SearchScopeTest'],
    tv: []
  },
  tv: {
    engine: [],
    app: ['PhoneLinkTvTest', 'LanTvRemoteTest'],
    tv: [
      'TvFirstRunAndQrLinkingTest',
      'TvFirstRunUiFlowTest',
      'TvLibraryFirstLoadTest',
      'TvNavigationAndSyncTest',
      'TvPlayerLifecycleTest',
      'TvPlaybackContinuityTest',
      'TvStreamRecoveryTest',
      'TvRemoteServerTest',
      'ReceiverWorkletSessionTest'
    ]
  }
}
const LANES = ['engine', 'jvm', 'device']
const RUNTIMES = { js: ['js'], rust: ['rust'], both: ['js', 'rust'] }

function fail(message) {
  console.error(message)
  process.exit(2)
}

function pick(raw, valid, what) {
  const list =
    raw === 'all'
      ? valid
      : raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
  const bad = list.filter((v) => !valid.includes(v))
  if (bad.length || !list.length)
    fail(`Unknown ${what}: ${bad.join(', ') || raw}. Use ${valid.join(', ')} or all.`)
  return list
}

function run(label, cmd, args, opts = {}) {
  console.log(`\n=== ${label}: ${cmd} ${args.join(' ')}`)
  const started = Date.now()
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: 'inherit', cwd: ROOT, ...opts })
    child.once('error', (err) => {
      console.error(`${label}: ${err.message}`)
      resolve({ label, ok: false, ms: Date.now() - started })
    })
    child.once('exit', (code) => resolve({ label, ok: code === 0, ms: Date.now() - started }))
  })
}

function engineLane(areas, runtimes) {
  const files = areas.flatMap((a) => AREAS[a].engine).map((f) => join('test/state-machines', f))
  if (!files.length) return []
  return runtimes.map(
    (runtime) => () =>
      run(`engine (${runtime})`, process.execPath, ['--test', '--test-force-exit', ...files], {
        env: { ...process.env, PEARTUBE_E2E_RUNTIME: runtime }
      })
  )
}

function jvmLane(areas) {
  const args = ['--console=plain']
  for (const [module, key] of [
    ['app', 'app'],
    ['tv', 'tv']
  ]) {
    const classes = areas.flatMap((a) => AREAS[a][key])
    if (!classes.length) continue
    args.push(`:${module}:testDebugUnitTest`, ...classes.flatMap((c) => ['--tests', `*.${c}`]))
  }
  if (args.length === 1) return []
  return [() => run('jvm', './gradlew', args, { cwd: join(ROOT, 'android') })]
}

function deviceLane(opts) {
  if (!opts.serial)
    fail('--lane=device needs --serial=<adb serial>; it never picks a device on its own.')
  const phone = opts.relay
    ? ['android/e2e.mjs', '--serial', opts.serial, '--relay', opts.relay]
    : ['android/e2e.mjs', '--serial', opts.serial, '--first-run-only']
  return [
    () => run('device: first run', process.execPath, phone),
    () =>
      run('device: full app', process.execPath, [
        'android/e2e-full-app.mjs',
        '--serial',
        opts.serial
      ])
  ]
}

function printMap() {
  for (const [area, lanes] of Object.entries(AREAS)) {
    console.log(`${area}`)
    console.log(`  engine: ${lanes.engine.join(', ') || '-'}`)
    console.log(`  jvm app: ${lanes.app.join(', ') || '-'}`)
    console.log(`  jvm tv:  ${lanes.tv.join(', ') || '-'}`)
  }
  console.log(
    'device: android/e2e.mjs, android/e2e-full-app.mjs (all areas, --lane=device --serial=...)'
  )
}

async function main() {
  const { values: opts } = parseArgs({
    options: {
      area: { type: 'string', default: 'all' },
      lane: { type: 'string', default: 'engine,jvm' },
      runtime: { type: 'string', default: 'js' },
      serial: { type: 'string' },
      relay: { type: 'string' },
      list: { type: 'boolean', default: false }
    }
  })
  if (opts.list) return printMap()
  const areas = pick(opts.area, Object.keys(AREAS), 'area')
  const lanes = pick(opts.lane, LANES, 'lane')
  const runtimes =
    RUNTIMES[opts.runtime] || fail(`Unknown runtime: ${opts.runtime}. Use js, rust or both.`)
  const steps = [
    ...(lanes.includes('engine') ? engineLane(areas, runtimes) : []),
    ...(lanes.includes('jvm') ? jvmLane(areas) : []),
    ...(lanes.includes('device') ? deviceLane(opts) : [])
  ]
  if (!steps.length) fail(`Nothing to run for area ${areas.join(',')} on lane ${lanes.join(',')}.`)
  const results = []
  for (const step of steps) results.push(await step())
  console.log('\n=== state machines')
  for (const r of results)
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.label}  ${(r.ms / 1000).toFixed(1)} s`)
  process.exitCode = results.every((r) => r.ok) ? 0 : 1
}

await main()
