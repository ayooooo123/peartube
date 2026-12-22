// `node ios/e2e.mjs --simulator <iPhone UDID> --apple-tv <Apple TV UDID>`: casts music from the iPhone simulator to the
// tvOS app in an Apple TV simulator, and checks that the TV plays it.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, createReadStream, mkdtempSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export const APPLE_TV_TEST = 'PearTubeUITests/MusicHubAndCraftUITests/testCastMusicFromIosToAppleTvSimulator'
const TV_BUNDLE = 'com.peartube.tv.dev'

// AVPlayer on the TV asks for byte ranges.
function serveAudio(file) {
  const { size } = statSync(file)
  return createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
    const start = range ? Number(range[1]) : 0
    const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1
    if (start > end) return res.writeHead(416, { 'content-range': `bytes */${size}` }).end()
    res.writeHead(range ? 206 : 200, {
      'content-type': 'audio/mp4',
      'accept-ranges': 'bytes',
      'content-length': end - start + 1,
      ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {})
    })
    if (req.method === 'HEAD') res.end()
    else createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res)
  })
}

async function freePort() {
  const server = createTcpServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  server.close()
  await once(server, 'close')
  return port
}

async function until(what, seconds, read) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(500)) {
    const value = await read().catch(() => null)
    if (value) return value
  }
  throw new Error(`Timed out after ${seconds} s: ${what}`)
}

export async function castToAppleTv({ root, iphone, tv, runDir }) {
  const run = (program, argv, options = {}) => execFileSync(program, argv, { cwd: root, stdio: 'inherit', ...options })
  const logged = (name, argv, env = {}) => {
    const log = openSync(join(runDir, `${name}.log`), 'w')
    try {
      console.log(`xcodebuild ${argv.join(' ')}\n  log: ${join(runDir, `${name}.log`)}`)
      return spawnSync('xcodebuild', argv, { cwd: root, stdio: ['ignore', log, log], env: { ...process.env, ...env } }).status
    } finally {
      closeSync(log)
    }
  }
  const privateDir = mkdtempSync(join(tmpdir(), 'peartube-apple-tv-'))
  const result = { schemaVersion: 1, at: new Date().toISOString(), mode: 'apple-tv', simulator: iphone, appleTv: tv, test: APPLE_TV_TEST, passed: false }
  let audio
  try {
    const file = join(privateDir, 'sample.m4a')
    run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '180', '-c:a', 'aac', '-movflags', '+faststart', '-y', file])
    audio = serveAudio(file).listen(0, '127.0.0.1')
    await once(audio, 'listening')
    // Both simulators share the network of this Mac.
    const audioUrl = `http://127.0.0.1:${audio.address().port}/sample.m4a`

    run('node', ['tvos/project.mjs'])
    const products = 'tvos/build/simulator'
    assert.equal(logged('tvos-build', ['-project', 'tvos/PearTubeTV.xcodeproj', '-scheme', 'PearTubeTV', '-configuration', 'Debug', '-destination', `platform=tvOS Simulator,id=${tv}`, '-derivedDataPath', products, 'build']), 0, 'The tvOS app must build')
    // `bootstatus -b` boots a simulator that is shut down. One at a time and before the test, to keep the load down.
    for (const udid of [iphone, tv]) run('xcrun', ['simctl', 'bootstatus', udid, '-b'], { stdio: 'ignore' })
    run('xcrun', ['simctl', 'install', tv, join(products, 'Build/Products/Debug-appletvsimulator/PearTubeTV.app')])
    const castPort = await freePort()
    run('xcrun', ['simctl', 'launch', '--terminate-running-process', tv, TV_BUNDLE], { env: { ...process.env, SIMCTL_CHILD_PEARTUBE_CAST_PORT: String(castPort) } })
    const askTv = async () => (await fetch(`http://127.0.0.1:${castPort}/cast/state`, { signal: AbortSignal.timeout(5000) })).json()
    const tvState = async () => (await askTv()).state
    const idle = await until('the tvOS app must answer on its cast port', 60, askTv)
    assert.equal(idle.state.playing, false, 'The TV must not play before the test')

    run('node', ['ios/project.mjs'])
    const xcresult = join(privateDir, 'AppleTv.xcresult')
    result.exitCode = logged('ios-test', ['-project', 'ios/PearTube.xcodeproj', '-scheme', 'PearTube', '-destination', `platform=iOS Simulator,id=${iphone}`, '-derivedDataPath', 'ios/build/simulator', '-resultBundlePath', xcresult, '-parallel-testing-enabled', 'NO', `-only-testing:${APPLE_TV_TEST}`, 'test'], {
      TEST_RUNNER_PEARTUBE_E2E_AUDIO_URL: audioUrl,
      // Real TVs on this network advertise the same service. The test must not cast to them.
      TEST_RUNNER_PEARTUBE_E2E_APPLE_TV_ID: idle.deviceId
    })
    spawnSync('xcrun', ['xcresulttool', 'export', 'attachments', '--path', xcresult, '--output-path', join(runDir, 'attachments')], { stdio: 'ignore' })
    const summary = JSON.parse(run('xcrun', ['xcresulttool', 'get', 'test-results', 'summary', '--path', xcresult, '--compact'], { stdio: 'pipe', encoding: 'utf8' }))
    result.tests = { passed: summary.passedTests, failed: summary.failedTests, skipped: summary.skippedTests }
    result.failures = (summary.testFailures ?? []).map(failure => failure.failureText)
    result.tv = await tvState()
    assert.equal(result.exitCode, 0, 'The iOS test must pass')
    assert.deepEqual(result.tests, { passed: 1, failed: 0, skipped: 0 }, 'Exactly this test must run')

    // The test ends with the tap on the TV, so check here that the TV really plays.
    const playing = await until('the TV must play the music that the phone cast', 20, async () => {
      const state = await tvState()
      result.tv = state
      return state.mediaKind === 'music' && state.playing && state.positionMs > 0 && state
    })
    result.tv = await until('playback on the TV must advance', 10, async () => {
      const state = await tvState()
      return state.positionMs > playing.positionMs + 1000 && state
    })
    result.passed = true
  } catch (error) {
    result.error = error.stack
    process.exitCode = 1
  } finally {
    for (const udid of [iphone, tv]) spawnSync('xcrun', ['simctl', 'shutdown', udid], { stdio: 'ignore' })
    audio?.close()
    audio?.closeAllConnections()
    rmSync(privateDir, { recursive: true, force: true })
    writeFileSync(join(runDir, 'result.json'), JSON.stringify(result, null, 2) + '\n')
  }
  console.log(JSON.stringify(result, null, 2))
}
