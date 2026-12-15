// Playback on the engine side: what the phone player, PiP and Background Audio read from the relay.
// - Range reads answer 206 with the right bytes at the start, the middle (a seek) and the end.
// - Players drop reads all the time (seek, prefetch, leaving PiP); ten dropped reads leave the relay serving.
// - The M3U playlist lists the song with a stream URL that plays.
// The Android player states (PiP, Background Audio, audio focus) run in the jvm lane.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  acquireDone,
  blobUrl,
  entries,
  readBlob,
  startMediaSource,
  startRelay,
  startTestnet
} from './lib.mjs'

test('playback: range reads, dropped reads, playlist', { timeout: 120_000 }, async (t) => {
  const testnet = await startTestnet(3)
  const media = await startMediaSource()
  const relay = await startRelay({ bootstrap: testnet.bootstrap })
  t.after(async () => {
    await relay.close()
    await media.close()
    await testnet.close()
  })
  const song = media.song('night-drive', 3 * 1024 * 1024)
  await acquireDone(relay, { id: 'music:nightdrive', title: 'Night Drive', url: song.url })
  const entry = (await entries(relay)).find((e) => e.id === 'music:nightdrive')
  const size = song.body.length

  await t.test('range reads: start, seek, end', async () => {
    for (const [start, end] of [
      [0, 15],
      [1_500_000, 1_565_535],
      [size - 100, size - 1]
    ]) {
      const res = await readBlob(relay, entry, `bytes=${start}-${end}`)
      assert.equal(res.status, 206)
      assert.equal(res.headers.get('content-range'), `bytes ${start}-${end}/${size}`)
      assert.ok(res.body.equals(song.body.subarray(start, end + 1)), `bytes ${start}-${end} match`)
    }
  })

  await t.test('dropped reads leave the relay serving', async () => {
    for (let i = 0; i < 10; i++) {
      const ac = new AbortController()
      const res = await fetch(blobUrl(relay, entry), {
        signal: ac.signal,
        headers: i % 2 ? { range: 'bytes=1048576-' } : {}
      })
      await res.body.getReader().read()
      ac.abort()
    }
    const after = await readBlob(relay, entry, 'bytes=0-15')
    assert.equal(after.status, 206)
    assert.ok(after.body.equals(song.body.subarray(0, 16)))
    assert.equal((await relay.apiJson('/v1/status')).status, 200)
  })

  await t.test('playlist: the song has a playable stream URL', async () => {
    const text = await (await fetch(relay.url + '/v1/playlist.m3u')).text()
    const lines = text.trim().split('\n')
    assert.equal(lines[0], '#EXTM3U')
    const at = lines.findIndex((l) => l.includes('(music:nightdrive)'))
    assert.ok(at > 0, 'the playlist names the song')
    const res = await fetch(new URL(lines[at + 1], relay.url), { headers: { range: 'bytes=0-15' } })
    assert.equal(res.status, 206)
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(song.body.subarray(0, 16)))
  })
})
