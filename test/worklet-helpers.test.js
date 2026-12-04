import test from 'node:test'
import assert from 'node:assert/strict'
import { createQueue, withTimeout } from '../worklet/helpers.js'

test('createQueue serializes independent lanes so slow LAN work does not block node calls', async () => {
  const mainQueue = createQueue()
  const lanQueue = createQueue()
  const order = []

  let releaseLan
  const slowLan = lanQueue(() => new Promise(resolve => {
    order.push('lan-start')
    releaseLan = () => { order.push('lan-end'); resolve('lan') }
  }))

  const unlockResult = await mainQueue(async () => {
    order.push('unlock')
    return 'unlocked'
  })
  assert.equal(unlockResult, 'unlocked')
  assert.deepEqual(order, ['lan-start', 'unlock'])

  releaseLan()
  assert.equal(await slowLan, 'lan')
  assert.deepEqual(order, ['lan-start', 'unlock', 'lan-end'])
})

test('createQueue continues after a rejected step and idle() settles', async () => {
  const q = createQueue()
  await assert.rejects(() => q(async () => { throw new Error('boom') }), /boom/)
  const next = await q(async () => 42)
  assert.equal(next, 42)
  await q.idle()
})

test('withTimeout rejects slow promises and resolves fast ones', async () => {
  const fast = await withTimeout(Promise.resolve('ok'), 200, 'timed out')
  assert.equal(fast, 'ok')
  await assert.rejects(
    () => withTimeout(new Promise(() => {}), 30, 'LAN rebind timed out'),
    /LAN rebind timed out/
  )
})
