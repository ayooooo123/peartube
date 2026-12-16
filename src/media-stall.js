// Finds a P2P media read that hangs on a wedged peer connection, and closes that connection so discovery dials a fresh
// one. On a TV the LAN UDX stream to a relay went silent but stayed open, and each retry of the player's 20 s read rode
// that stream until playback failed. libudx arms its first retransmit at one RTO (1 s to 30 s), re-arms at twice the
// RTO after each timeout, and closes the stream only after more than 6 timeouts in a row, so a silent stream can
// outlast several player retries. While the LAN connection lived, the node also refused a DHT connection to the same
// relay.
//
// The guard closes a peer's connection only when all of these hold for the wait time: the core got no block, the peer
// has had requests in flight for the core the whole time, and the connection received no bytes. The wait time is
// stallMs, or three times the longest recent gap between blocks, so a slow read that still moves gets more time. A
// connection that carries cast control stays open, because closing it would end the cast. Each peer gets at most
// MAX_RESETS resets, and the wait before each one doubles. The log names a peer by a key prefix, never by its address.
// Hypercore counts a request done when its data arrives, before it verifies and stores it, so a peer whose data waits
// on a slow disk shows no requests; the log counts the data the peer sent that is still being processed.
// A read starts its watch before its first network wait, the seeks of a non-uniform blob included. While the player
// holds the read back, the read waits on the player, not on the network: the watch pauses, logs nothing, and a block
// that lands meanwhile adds no gap, so a paused cast neither logs stalls nor stretches the wait for the next real one.
import b4a from 'b4a'
import { CAST } from '../spec/protocols.js'

const GAP_FACTOR = 3
const RECENT_GAPS = 8
const MAX_RESETS = 4
const RESET_MEMORY_MS = 10 * 60_000

// Bytes the connection received. rawBytesRead grows only when a whole encrypted frame arrives, and a 512 KiB block is
// one frame, so a slow link would look quiet until the block completes; the UDX stream counts every packet.
const received = (stream) => (stream.rawBytesRead || 0) + (stream.rawStream?.bytesReceived || 0)

export function createStallGuard({ stallMs = 6000, now = Date.now } = {}) {
  const resets = new Map() // remote public key hex -> { count, at }

  // Counts the reset when it is allowed. The first one needs no wait; the next waits stallMs * 2^count after it.
  function allowReset(key, t) {
    let prev = resets.get(key)
    if (prev && t - prev.at > RESET_MEMORY_MS) prev = null
    if (prev && (prev.count >= MAX_RESETS || t - prev.at < stallMs * 2 ** prev.count)) return null
    const count = (prev?.count || 0) + 1
    resets.set(key, { count, at: t })
    return count
  }

  // Watches one read of `core`. check() runs one pass (the timer calls it); stop() ends the watch.
  function watch(core, { hex, position }) {
    const start = now()
    let lastBlockAt = start
    let blocks = 0
    let reportedAt = 0
    let paused = false
    const gaps = []
    // peer connection -> { bytes, at, busy }: when its received byte count last changed or its requests began
    const conns = new Map()

    function observe(t) {
      for (const peer of core.peers) {
        const bytes = received(peer.stream)
        const busy = peer.inflight > 0
        const seen = conns.get(peer.stream)
        // Silence counts only while the peer has requests in flight. The check runs every stallMs / 4, so a request
        // sent after an idle spell starts its silence at the first check that sees it.
        if (!seen || seen.bytes !== bytes || !busy || !seen.busy)
          conns.set(peer.stream, { bytes, at: t, busy })
      }
    }

    const onDownload = (index, byteLength, from) => {
      const t = now()
      // The time to the first block includes the seek, and a block that lands while the player holds the read back
      // measures the player, so only the gaps the read waited through count.
      if (blocks++ > 0 && !paused) gaps.push(t - lastBlockAt)
      if (gaps.length > RECENT_GAPS) gaps.shift()
      lastBlockAt = t
      const seen = from && conns.get(from.stream)
      if (seen) seen.at = t
    }

    function check() {
      const t = now()
      observe(t)
      if (paused) return
      const wait = Math.max(stallMs, GAP_FACTOR * Math.max(0, ...gaps))
      if (t - lastBlockAt < wait || t - reportedAt < wait) return
      reportedAt = t
      const verdicts = core.peers.map((peer) => {
        const raw = peer.stream.rawStream
        const quiet = t - conns.get(peer.stream).at
        let verdict
        if (peer.inflight === 0)
          verdict =
            peer.dataProcessing > 0 ? 'kept: its data is being processed' : 'kept: no requests'
        else if (quiet < wait) verdict = 'kept: still receiving'
        else if (peer.protomux.opened({ protocol: CAST.protocol }))
          verdict = 'kept: carries cast control'
        else {
          const count = allowReset(b4a.toString(peer.remotePublicKey, 'hex'), t)
          if (count) {
            peer.stream.destroy()
            verdict = `reset ${count}/${MAX_RESETS}`
          } else verdict = 'kept: reset limit'
        }
        return (
          `peer ${b4a.toString(peer.remotePublicKey, 'hex').slice(0, 8)} inflight=${peer.inflight}` +
          ` processing=${peer.dataProcessing ?? '?'}` +
          ` rtt=${raw?.rtt ?? '?'} retransmits=${raw?.retransmits ?? '?'} quiet=${quiet} ms: ${verdict}`
        )
      })
      console.error(
        `Media read stalled ${t - lastBlockAt} ms (wait ${wait} ms) at ${hex.slice(0, 12)} byte ${position()}: ` +
          `${verdicts.length} peer(s)${verdicts.length ? '; ' + verdicts.join('; ') : ''}`
      )
    }

    observe(start)
    core.on('download', onDownload)
    const timer = setInterval(check, Math.max(50, stallMs >> 2))
    timer.unref?.()
    return {
      check,
      // The player stopped taking bytes: the read waits on it until resume().
      pause() {
        paused = true
      },
      // The player takes bytes again: the read waits on the network from now.
      resume() {
        paused = false
        lastBlockAt = now()
      },
      stop() {
        clearInterval(timer)
        core.off('download', onDownload)
      }
    }
  }

  return { watch }
}
