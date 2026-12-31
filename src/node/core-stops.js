import b4a from 'b4a'
import hypercoreCrypto from 'hypercore-crypto'
import { toHex } from './replication-scopes.js'

const idOf = (discHex) => ({ protocol: 'hypercore/alpha', id: b4a.from(discHex, 'hex') })

// Cores that no peer may read (src/node/unshared.js). Stopping one closes its channel on every connection, in the middle
// of a download too, and leaves the rest of the connection alone.
export function createCoreStops(conns) {
  const stopped = new Map() // discHex -> { asked, before }: connections that wanted the core; those open at the stop

  function close(state, discHex) {
    if (state.closed) return
    state.muxer.unpair(idOf(discHex))
    const channel = state.muxer.getLastChannel(idOf(discHex))
    if (!channel) return
    stopped.get(discHex).asked.add(state)
    channel.close()
  }

  function stop(keyHex) {
    const discHex = toHex(hypercoreCrypto.discoveryKey(b4a.from(keyHex, 'hex')))
    if (stopped.has(discHex)) return
    stopped.set(discHex, { asked: new Set(), before: new Set(conns.values()) })
    for (const state of conns.values()) {
      close(state, discHex)
      // Hypercore opens the channel of a connection that is still in its handshake once that ends.
      state.muxer.stream.opened.then(() => {
        if (stopped.has(discHex)) close(state, discHex)
      })
    }
  }

  // Whether the core is stopped; the connection is remembered for resume().
  function refuses(state, discHex) {
    const entry = stopped.get(discHex)
    entry?.asked.add(state)
    return Boolean(entry)
  }

  // A peer does not ask for a core twice on one connection, so this side offers it with `offer(state, discoveryKey)`.
  // Hypercore still counts the core as attached to a connection it was cut from: that one reconnects instead.
  // Without `offer` the core is gone from the disk and nobody is told.
  function resume(keyHex, offer) {
    const discoveryKey = hypercoreCrypto.discoveryKey(b4a.from(keyHex, 'hex'))
    const entry = stopped.get(toHex(discoveryKey))
    if (!entry) return
    stopped.delete(toHex(discoveryKey))
    if (!offer) return
    for (const state of entry.asked) {
      if (entry.before.has(state)) state.conn.destroy()
      else offer(state, discoveryKey).catch(() => {})
    }
  }

  function forgetConn(state) {
    for (const { asked, before } of stopped.values()) {
      asked.delete(state)
      before.delete(state)
    }
  }

  return { stop, resume, refuses, forgetConn }
}
