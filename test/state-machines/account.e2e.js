// Account vault: unconfigured → set up (unlocked) → locked → wrong passphrase (still locked) → unlocked, and an
// account write made while locked: sealed as pending, then applied on unlock.
import test from 'node:test'
import assert from 'node:assert/strict'
import { startRelay, startTestnet, waitFor } from './lib.mjs'

const PASSPHRASE = 'loopback e2e passphrase'

test(
  'account: vault set up, lock, unlock, and a write across a lock',
  { timeout: 180_000 },
  async (t) => {
    const testnet = await startTestnet(3)
    const relay = await startRelay({ bootstrap: testnet.bootstrap })
    t.after(async () => {
      await relay.close()
      await testnet.close()
    })
    const vault = async () => (await relay.apiJson('/v1/vault/status')).data
    let channelKey = ''

    await t.test('set up: unconfigured → configured and unlocked', async () => {
      assert.deepEqual([(await vault()).configured, (await vault()).locked], [false, false])
      const res = await relay.apiJson('/v1/vault/setup', {
        method: 'POST',
        body: { passphrase: PASSPHRASE, iterations: 10_000 }
      })
      assert.equal(res.status, 200, res.text)
      const st = await vault()
      assert.equal(st.configured, true)
      assert.equal(st.locked, false)
      assert.equal(st.slots.length, 1)
      assert.equal(st.slots[0].kind, 'passphrase')
      channelKey = st.channelKey
      assert.match(channelKey, /^[0-9a-f]{64}$/)
    })

    await t.test(
      'lock, wrong passphrase stays locked, right passphrase unlocks the same identity',
      async () => {
        assert.equal((await relay.apiJson('/v1/vault/lock', { method: 'POST' })).data.locked, true)
        assert.equal((await vault()).locked, true)
        const wrong = await relay.apiJson('/v1/vault/unlock', {
          method: 'POST',
          body: { passphrase: 'not it' }
        })
        assert.notEqual(wrong.status, 200, 'a wrong passphrase is refused')
        assert.equal((await vault()).locked, true)
        const right = await relay.apiJson('/v1/vault/unlock', {
          method: 'POST',
          body: { passphrase: PASSPHRASE }
        })
        assert.equal(right.status, 200, right.text)
        assert.equal(right.data.status.locked, false)
        assert.equal(right.data.status.channelKey, channelKey, 'unlock restores the same channel')
      }
    )

    const watched = async (key) =>
      (await relay.apiJson('/v1/account/state')).data?.watchHistory?.[key]?.positionMs
    const putWatch = (key, positionMs) =>
      relay.apiJson('/v1/account/item', {
        method: 'PUT',
        body: { key: 'watch:' + key, value: { positionMs, durationMs: 180_000 } }
      })

    await t.test('write while unlocked: the account state holds it', async () => {
      const res = await putWatch('clip-unlocked', 12_000)
      assert.equal(res.status, 200, res.text)
      assert.equal(await watched('clip-unlocked'), 12_000)
    })

    await t.test('write while locked: sealed as pending, applied on unlock', async () => {
      await relay.apiJson('/v1/vault/lock', { method: 'POST' })
      const res = await putWatch('clip-locked', 42_000)
      assert.equal(res.status, 200, res.text)
      assert.equal((await vault()).pendingCount, 1, 'the locked write waits sealed')
      const unlocked = await relay.apiJson('/v1/vault/unlock', {
        method: 'POST',
        body: { passphrase: PASSPHRASE }
      })
      assert.equal(unlocked.status, 200, unlocked.text)
      await waitFor(async () => (await watched('clip-locked')) === 42_000, {
        timeoutMs: 15_000,
        label: 'the sealed write to apply after unlock'
      })
      assert.equal((await vault()).pendingCount, 0, 'unlock drains the pending writes')
      assert.equal(await watched('clip-unlocked'), 12_000, 'the earlier write survives the lock')
    })
  }
)
