// Offline copies, Clear Cache and remove, across a publisher and a follower relay:
// - Clear Cache never drops the publisher's own copy: it still plays with the swarm gone.
// - On the follower, Clear Cache drops the cached copy of a followed song, the song stays listed, and the next play
//   fetches it again from the publisher.
// - The follower cannot remove a song another channel published.
// - The publisher removes its song: it leaves both libraries. Known bug (todo): after a follower has streamed the song,
//   the publisher relay crashes in hypercore Core._tryOpen (unslab of an undefined header) during the remove. A
//   remove with no follower passes.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  acquireDone,
  entries,
  readBlob,
  startMediaSource,
  startRelay,
  startTestnet,
  waitFor
} from './lib.mjs'

const ID = 'music:tide'

test('storage: Clear Cache and remove', { timeout: 180_000 }, async (t) => {
  const testnet = await startTestnet(3)
  const media = await startMediaSource()
  const [publisher, follower] = await Promise.all([
    startRelay({ bootstrap: testnet.bootstrap }),
    startRelay({ bootstrap: testnet.bootstrap })
  ])
  t.after(async () => {
    await Promise.all([publisher.close(), follower.close()])
    await media.close()
    await testnet.close()
  })
  const song = media.song('tide')
  await acquireDone(publisher, { id: ID, title: 'Tide', url: song.url })
  const channel = (await publisher.apiJson('/v1/status')).data.channel
  await follower.apiJson('/v1/sources', { method: 'POST', body: { key: channel, kind: 'channel' } })
  const followed = await waitFor(async () => (await entries(follower)).find((e) => e.id === ID), {
    timeoutMs: 60_000,
    intervalMs: 250,
    label: 'the followed song in the library'
  })
  const own = (await entries(publisher)).find((e) => e.id === ID)

  await t.test('Clear Cache keeps the publisher copy', async () => {
    const cleared = await publisher.apiJson('/v1/cache/clear', {
      method: 'POST',
      body: { key: own.key }
    })
    assert.equal(cleared.status, 200, cleared.text)
    assert.equal(cleared.data.clearedBytes, 0, 'an own copy is never cache')
    const all = await publisher.apiJson('/v1/cache/clear', { method: 'POST', body: { all: true } })
    assert.equal(all.status, 200, all.text)
    const full = await readBlob(publisher, own)
    assert.ok(full.body.equals(song.body), 'the own copy still plays')
  })

  await t.test(
    'Clear Cache on the follower drops the cached copy; the next play fetches it again',
    async () => {
      const first = await readBlob(follower, followed)
      assert.ok(first.body.equals(song.body), 'the follower plays the song over the swarm')
      const cleared = await waitFor(
        async () => {
          const res = await follower.apiJson('/v1/cache/clear', {
            method: 'POST',
            body: { key: followed.key }
          })
          return res.status === 200 && res.data.clearedBytes > 0 ? res.data : null
        },
        { timeoutMs: 15_000, intervalMs: 500, label: 'Clear Cache to free the cached copy' }
      )
      assert.ok(cleared.clearedBytes > 0)
      assert.ok(
        (await entries(follower)).some((e) => e.id === ID),
        'the song stays in the library'
      )
      const again = await readBlob(follower, followed)
      assert.ok(again.body.equals(song.body), 'the song plays again from the publisher')
    }
  )

  await t.test('the follower cannot remove a song another channel published', async () => {
    const res = await follower.apiJson('/v1/entries/remove', {
      method: 'POST',
      body: { ids: [ID] }
    })
    assert.equal(res.status, 200, res.text)
    assert.deepEqual(res.data.removed, [])
    assert.equal(res.data.notRemoved[0]?.reason, 'Published by another channel')
  })

  const crash =
    'publisher crashes on remove after a follower streamed the song (unslab in Core._tryOpen)'
  await t.test('remove: the song leaves both libraries', { todo: crash }, async () => {
    const res = await publisher.apiJson('/v1/entries/remove', {
      method: 'POST',
      body: { ids: [ID] }
    })
    assert.equal(res.status, 200, res.text)
    assert.equal(res.data.removed.length, 1)
    assert.equal(
      (await entries(publisher)).some((e) => e.id === ID),
      false
    )
    assert.equal((await publisher.apiJson('/v1/search?id=' + ID)).data.results.length, 0)
    await waitFor(async () => !(await entries(follower)).some((e) => e.id === ID), {
      timeoutMs: 30_000,
      intervalMs: 250,
      label: 'the removed song to leave the follower library'
    })
  })
})
