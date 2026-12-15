// A publisher removes songs that a follower has just streamed. The follower still holds each blob core open, so it
// asks the publisher for that core again while the publisher deletes it. The publisher must stay up, remove the songs,
// and the songs must leave the follower's library. Each removal is one chance to hit the purge window, so four songs
// make a missed window on a broken build very unlikely.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { startRelay, startTestnet } from './e2e_unified/lib/relay-harness.mjs'
import { waitFor } from './e2e_unified/lib/assertions.mjs'

const NAMES = ['followeda', 'followedb', 'followedc', 'followedd']
const IDS = NAMES.map((name) => `music:${name}`)

test(
  'remove after a follower streamed the songs: the publisher stays up',
  { timeout: 180_000 },
  async (t) => {
    const songs = new Map(NAMES.map((name) => [`/${name}.mp3`, randomBytes(512 * 1024)]))
    const media = createServer((req, res) => {
      const song = songs.get(req.url)
      if (!song) return res.writeHead(404).end()
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': song.length })
      res.end(song)
    })
    await new Promise((resolve) => media.listen(0, '127.0.0.1', resolve))
    const testnet = await startTestnet(3)
    const [publisher, follower] = await Promise.all([
      startRelay({ bootstrap: testnet.bootstrap }),
      startRelay({ bootstrap: testnet.bootstrap })
    ])
    t.after(async () => {
      await Promise.all([publisher.close(), follower.close()])
      await new Promise((resolve) => media.close(resolve))
      await testnet.close()
    })
    const entries = async (relay) => (await relay.apiJson('/v1/entries')).data.results
    const alive = (what) => (err) => {
      throw new Error(`publisher ${what}: ${err.message}\n${publisher.logs.slice(-10).join('\n')}`)
    }

    for (const name of NAMES) {
      const job = await publisher.apiJson('/v1/acquire', {
        method: 'POST',
        body: {
          id: `music:${name}`,
          title: name,
          source: { url: `http://127.0.0.1:${media.address().port}/${name}.mp3` }
        }
      })
      assert.equal(job.status, 200, job.text)
      await waitFor(
        async () => (await publisher.apiJson('/v1/jobs/' + job.data.jobId)).data?.status === 'done',
        { timeoutMs: 30_000, label: `${name} stored on the publisher` }
      )
    }
    const channel = (await publisher.apiJson('/v1/status')).data.channel
    await follower.apiJson('/v1/sources', {
      method: 'POST',
      body: { key: channel, kind: 'channel' }
    })
    const followed = await waitFor(
      async () => {
        const list = (await entries(follower)).filter((e) => IDS.includes(e.id))
        return list.length === IDS.length && list
      },
      { timeoutMs: 60_000, intervalMs: 250, label: 'the songs in the follower library' }
    )
    for (const entry of followed) {
      const streamed = await fetch(follower.url + '/v1/blob?' + entry.streamUrl.split('?')[1])
      const want = songs.get(`/${entry.id.slice('music:'.length)}.mp3`)
      assert.ok(
        Buffer.from(await streamed.arrayBuffer()).equals(want),
        `the follower streams all of ${entry.id}`
      )
    }

    const removed = await publisher
      .apiJson('/v1/entries/remove', { method: 'POST', body: { ids: IDS } })
      .catch(alive('dropped the remove'))
    assert.equal(removed.status, 200, removed.text)
    assert.equal(removed.data.removed.length, IDS.length)
    // The follower asks for the deleted cores again after the remove returns; the publisher must survive that too.
    await delay(2000)
    const status = await publisher.apiJson('/v1/status').catch(alive('died after the remove'))
    assert.equal(status.status, 200)
    assert.equal(
      (await entries(publisher)).some((e) => IDS.includes(e.id)),
      false
    )
    await waitFor(async () => !(await entries(follower)).some((e) => IDS.includes(e.id)), {
      timeoutMs: 30_000,
      intervalMs: 250,
      label: 'the removed songs to leave the follower library'
    })
  }
)
