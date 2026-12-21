import test from 'node:test'
import assert from 'node:assert/strict'
import { createLazyBackoff, createRuntimeGuards } from '../src/node/runtime-guards.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('an idle node holds no event-loop sampler', () => {
  const guards = createRuntimeGuards()
  assert.equal(guards.backoff.active, false)
  guards.destroy()
})

test('the sampler starts on first use and stops after the idle window', async () => {
  const backoff = createLazyBackoff({ idleMs: 40 })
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
