import test from 'node:test'
import assert from 'node:assert/strict'
import * as runtimeGuards from '../src/node/runtime-guards.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('an idle node holds no event-loop sampler', () => {
  const guards = runtimeGuards.createRuntimeGuards()
  assert.equal(guards.backoff.active, false)
  guards.destroy()
})

test('the sampler starts on first use and stops after the idle window', async () => {
  assert.equal(typeof runtimeGuards.createLazyBackoff, 'function')
  const backoff = runtimeGuards.createLazyBackoff({ idleMs: 40 })
  assert.equal(backoff.backoff(), false)
  assert.equal(backoff.active, true)
  await sleep(20)
  await backoff.wait()
  await sleep(30)
  assert.equal(backoff.active, true, 'recent use keeps the sampler')
  await sleep(60)
  assert.equal(backoff.active, false, 'idle sampler is released')
  await backoff.wait()
  assert.equal(backoff.active, true, 'next use starts it again')
  backoff.destroy()
  assert.equal(backoff.active, false)
  assert.equal(backoff.backoff(), false)
  await backoff.wait()
  assert.equal(backoff.active, false, 'destroyed backoff never restarts')
})

test('a wait pending past the idle window does not spin the idle timer', async (t) => {
  assert.equal(typeof runtimeGuards.createLazyBackoff, 'function')
  const backoff = runtimeGuards.createLazyBackoff({ maxDelay: 50, idleMs: 10 })
  // The sampler and idle timers are unref'd; hold the loop open while the wait is pending.
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => {
    clearInterval(keepAlive)
    backoff.destroy()
  })
  backoff.backoff()
  // Block the loop past maxDelay so the sampler reports lag and wait() stays pending.
  const until = Date.now() + 120
  while (Date.now() < until);
  const realSetTimeout = globalThis.setTimeout
  let armed = 0
  globalThis.setTimeout = (...args) => {
    armed++
    return realSetTimeout(...args)
  }
  const started = Date.now()
  try {
    await backoff.wait()
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
  const pendingMs = Date.now() - started
  assert.ok(pendingMs > 20, `wait stayed pending past idleMs (${pendingMs} ms)`)
  assert.ok(
    armed <= Math.ceil(pendingMs / 10) + 2,
    `idle timer re-armed ${armed} times in ${pendingMs} ms`
  )
})
