// Discover and follows between two relays on one testnet: the phone follows a channel, sees its songs, plays them
// over the swarm, and unfollows.
// - Follow: the channel shows in /v1/sources and its song shows in the follower's library with the bytes intact.
// - Unfollow: the channel leaves /v1/sources and its song leaves the follower's library.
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

test('discover: follow a channel, play its song, unfollow', { timeout: 180_000 }, async (t) => {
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
  const song = media.song('open-road')
  await acquireDone(publisher, { id: 'music:openroad', title: 'Open Road', url: song.url })
  const channel = (await publisher.apiJson('/v1/status')).data.channel
  assert.match(channel, /^[0-9a-f]{64}$/)

  await t.test(
    'follow: the song shows in the follower library and plays over the swarm',
    async () => {
      const res = await follower.apiJson('/v1/sources', {
        method: 'POST',
        body: { key: channel, kind: 'channel' }
      })
      assert.equal(res.status, 200, res.text)
      assert.ok(
        res.data.sources.some((s) => s.key === channel),
        'the channel is followed'
      )
      const entry = await waitFor(
        async () => (await entries(follower)).find((e) => e.id === 'music:openroad'),
        { timeoutMs: 60_000, intervalMs: 250, label: 'the followed song in the library' }
      )
      assert.equal(entry.source, channel)
      assert.equal(entry.sha256, song.sha256)
      const full = await readBlob(follower, entry)
      assert.equal(full.status, 200)
      assert.ok(full.body.equals(song.body), 'swarm bytes equal the source bytes')
    }
  )

  await t.test('unfollow: the channel and its song leave the follower', async () => {
    const res = await follower.apiJson('/v1/sources/' + channel, { method: 'DELETE' })
    assert.equal(res.status, 200, res.text)
    assert.equal(
      res.data.sources.some((s) => s.key === channel),
      false
    )
    await waitFor(async () => !(await entries(follower)).some((e) => e.id === 'music:openroad'), {
      timeoutMs: 15_000,
      intervalMs: 250,
      label: 'the unfollowed song to leave the library'
    })
  })
})
