#!/usr/bin/env node
// Deterministic offline multi-source playback & chaos driver.
//
// Loads the shipped `web/assets/peartube_web.wasm` player engine (the same C ABI
// the browser worker uses) in Node, feeds it bytes through a virtualized Range
// transport (no sockets, no external media), and reports raw timing/decoded-frame
// evidence for the Python benchmark harness to evaluate.
//
// Contract:
//   node playback_wasm_driver.mjs --plan <plan.json> --out <result.json>
//
// `plan.mode` is either `reference` (build keyframe frame-hash reference) or
// `case` (run one benchmark case). In case mode the process prints a ready line,
// waits for `go\n` on stdin, runs the case, writes the result, prints done, and
// holds until stdin closes so the external telemetry sampler can capture the
// final /proc snapshot.

import readline from 'node:readline'
import { PlaybackDriver } from './playback_driver.mjs'
import { parseArgs, readJsonFile, writeJsonAtomic } from './playback_runtime.mjs'

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || !args.plan || !args.out) {
    process.stderr.write('usage: playback_wasm_driver.mjs --plan <plan.json> --out <result.json>\n')
    return 2
  }
  const plan = readJsonFile(args.plan)
  const driver = new PlaybackDriver(plan)
  driver.loadFixtures()
  await driver.loadEngine()

  if (plan.mode === 'reference') {
    const ref = await driver.buildReference()
    writeJsonAtomic(args.out, ref)
    return 0
  }

  driver.loadReference()
  await driver.warmup()

  const rl = readline.createInterface({ input: process.stdin })
  const lines = []
  let waiter = null
  let closed = false
  rl.on('line', (line) => {
    if (waiter) {
      const w = waiter
      waiter = null
      w(line)
    } else lines.push(line)
  })
  rl.on('close', () => {
    closed = true
  })
  const nextLine = () =>
    lines.length
      ? Promise.resolve(lines.shift())
      : closed
        ? Promise.resolve(null)
        : new Promise((resolve) => {
            waiter = resolve
          })
  const waitEnd = () =>
    closed ? Promise.resolve() : new Promise((resolve) => rl.once('close', resolve))

  console.log(
    JSON.stringify({
      event: 'ready',
      case: plan.case,
      engine_sha256: driver.engineSha256,
      tier: driver.engine.abi?.tier || null
    })
  )
  const go = await nextLine()
  if (go !== 'go') {
    throw new Error(`expected go handshake, got ${JSON.stringify(go)}`)
  }
  const result = driver.runCase()
  writeJsonAtomic(args.out, result)
  console.log(JSON.stringify({ event: 'done', case: plan.case, ok: result.ok }))
  await waitEnd()
  return 0
}

main()
  .then((code) => {
    process.exitCode = code ?? 0
  })
  .catch((err) => {
    process.stderr.write(String(err?.stack || err) + '\n')
    process.exitCode = 1
  })
