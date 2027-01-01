import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPeerCommands } from '../src/peer-commands.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')

// Routes served by the native Rust engine (`peartube-native`) even before JS relay parity lands.
const NATIVE_ONLY_RPCS = new Set(['discover.audio'])

test('gen-ipc-routes --check confirms generated Swift, Kotlin, and Rust tables match spec/ipc-routes.json', () => {
  const out = execFileSync(
    process.execPath,
    [join(ROOT, 'scripts/gen-ipc-routes.mjs'), '--check'],
    {
      cwd: ROOT,
      encoding: 'utf8'
    }
  )
  assert.equal(out.trim(), 'ipc-routes:check ok')
})

test('spec/ipc-routes.json has 100% route parity across Swift, Kotlin, Rust, and src/peer-commands.js', () => {
  const spec = JSON.parse(read('spec/ipc-routes.json'))
  const swift = read('ios/App/GeneratedIpcRoutes.swift')
  const kotlin = read('android/app/src/main/kotlin/com/peartube/shared/GeneratedIpcRoutes.kt')
  const rust = read('desktop/src/ipc_routes_gen.rs')
  const peer = createPeerCommands(() => null)

  const specRpcs = new Set()
  for (const [verb, path, rpc] of spec.exact) {
    specRpcs.add(rpc)
    assert.ok(swift.includes(`"${verb} ${path}": ("${rpc}"`), `Swift missing exact ${verb} ${path}`)
    assert.ok(
      kotlin.includes(`"${verb} ${path}" to ("${rpc}"`),
      `Kotlin missing exact ${verb} ${path}`
    )
    assert.ok(
      rust.includes(`("${verb}", "${path}", "${rpc}"`),
      `Rust missing exact ${verb} ${path}`
    )
  }

  for (const pat of spec.patterns) {
    specRpcs.add(pat.rpc)
    const suffix = pat.suffix || ''
    assert.ok(
      swift.includes(`("${pat.verb}", "${pat.prefix}", "${suffix}", "${pat.rpc}"`),
      `Swift missing pattern ${pat.verb} ${pat.prefix}*${suffix}`
    )
    assert.ok(
      kotlin.includes(`IpcPatternRoute("${pat.verb}", "${pat.prefix}", "${suffix}", "${pat.rpc}"`),
      `Kotlin missing pattern ${pat.verb} ${pat.prefix}*${suffix}`
    )
    assert.ok(
      rust.includes(`("${pat.verb}", "${pat.prefix}", "${suffix}", "${pat.rpc}"`),
      `Rust missing pattern ${pat.verb} ${pat.prefix}*${suffix}`
    )
  }

  for (const rpc of specRpcs) {
    if (NATIVE_ONLY_RPCS.has(rpc)) continue
    assert.ok(peer.has(rpc), `spec/ipc-routes.json maps unknown peer-commands handler: ${rpc}`)
  }

  // Every control method registered in src/peer-commands.js must be reachable from spec/ipc-routes.json.
  const peerSrc = read('src/peer-commands.js')
  const handlerNames = [
    ...peerSrc.matchAll(/^\s{4}'([^']+)':\s*async\b|^\s{4}([a-zA-Z0-9_]+):\s*async\b/gm)
  ].map((m) => m[1] || m[2])
  assert.ok(
    handlerNames.length >= 40,
    `expected >= 40 handlers in peer-commands.js, got ${handlerNames.length}`
  )
  for (const name of handlerNames) {
    assert.ok(
      specRpcs.has(name),
      `src/peer-commands.js handler "${name}" missing from spec/ipc-routes.json`
    )
  }
})

test('hand-maintained route mappers delegate to generated tables and Xcode project includes GeneratedIpcRoutes.swift', () => {
  const swiftApi = read('ios/App/LoopbackApi.swift')
  assert.doesNotMatch(swiftApi, /\bfunc\s+mapLoopbackRouteToHRPC\b/)

  const ktIpc = read('android/app/src/main/kotlin/com/peartube/shared/PearTubeIpc.kt')
  assert.doesNotMatch(ktIpc, /\bfun\s+mapLoopbackRouteToHrpc\b/)

  const rsApi = read('desktop/src/api.rs')
  assert.doesNotMatch(rsApi, /\bfn\s+map_route_to_hrpc\b/)
  assert.ok(rsApi.includes('crate::ipc_routes_gen::map_route_to_hrpc'))

  const pbxproj = read('ios/PearTube.xcodeproj/project.pbxproj')
  assert.ok(pbxproj.includes('GeneratedIpcRoutes.swift in Sources'))
})
