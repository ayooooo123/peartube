// The production worklet in a process of its own, so that a test can kill it as a phone does: SIGKILL, no shutdown.
// Messages: { call, params } answers { result } or { error }; { arm: { file, when, nth } } kills the process just
// before or just after the nth rename onto a file of that name, which is where a state file's write takes effect.
import fs from 'node:fs'
import { basename } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'

const die = () => process.kill(process.pid, 'SIGKILL')
let armed = null
const rename = fs.renameSync
fs.renameSync = (from, to) => {
  const hit = armed && basename(String(to)) === armed.file && --armed.nth === 0
  if (hit && armed.when === 'before') return die()
  rename(from, to)
  if (hit) die()
}
syncBuiltinESMExports()

const { spawnProductionWorklet } = await import('../worklet-harness.js')
const worklet = await spawnProductionWorklet()

process.on('message', async ({ call, params, arm }) => {
  if (arm) {
    armed = { nth: 1, when: 'after', ...arm }
    return process.send({ result: true })
  }
  if (call === 'close') {
    await worklet.close()
    return process.exit(0)
  }
  if (call === 'events') return process.send({ result: worklet.events })
  try {
    process.send({ result: (await worklet.call(call, params)) ?? null })
  } catch (err) {
    process.send({ error: err?.message || String(err) })
  }
})
process.send({ result: 'ready' })
