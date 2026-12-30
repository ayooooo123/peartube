// After a network change (Wi-Fi to mobile data), closes the open connections that died with the old network, and dials
// their peers again. Hyperswarm sends a keepalive on a network change but closes nothing, and it never dials a peer
// that it still counts as connected, so a film waited 8 to 13 s for the old connection to time out.
//
// Nothing runs here until the DHT reports a change. Then each open connection gets a keepalive every STEP_MS. libudx
// on the other side acknowledges those packets itself, so a peer with an older app answers too, and one received byte
// keeps a connection for good. A connection is closed only after STEPS checks without a byte, or after eight of its
// round trips when that is longer: on a link that lost 10% of the packets each way, the slowest of 5,200 answers from
// a live connection took 3.5 s. Checks are counted, not time: packets that waited through a sleep or a blocked event
// loop are read before the next check. A further change starts the checks again from zero.
//
// The first step only sets the starting counts: packets of the old network can still wait in the socket at the change.
//
// These are never closed here, and time out as before:
// - all connections, when this node has no usable address, or until something arrives from the new network: the
//   network itself is down then, and the same connections may work again when it returns;
// - one that carries cast control, because closing it would end the cast.
import b4a from 'b4a'
import Protomux from 'protomux'
import { CAST } from '../../spec/protocols.js'
import { joinPeer, leavePeer } from './peer-refs.js'

const STEP_MS = 500
const STEPS = 8

const received = (conn) => conn.rawStream?.bytesReceived || 0
const usable = ({ host, internal }) => !internal && !/^(fe80:|169\.254\.)/i.test(host)

export function createLinkCheck({ swarm, conns, stopped }) {
  let timer = null

  function stop() {
    clearInterval(timer)
    timer = null
  }

  // One dial now, not after Hyperswarm's backoff. Leaving at once keeps the later retries as they were.
  function redial(key) {
    if (stopped()) return
    const hex = b4a.toString(key, 'hex')
    joinPeer(swarm, 'link-check', hex)
    leavePeer(swarm, 'link-check', hex)
  }

  swarm.dht.on('network-change', (interfaces) => {
    stop()
    if (!interfaces.some(usable)) return
    const { udx } = swarm.dht
    let arrived = udx.bytesReceived
    const silent = new Map([...conns].map((conn) => [conn, received(conn)]))
    let steps = -1
    timer = setInterval(() => {
      if (stopped()) return stop()
      const first = steps < 0
      if (first || udx.bytesReceived !== arrived) steps++
      for (const [conn, bytes] of silent) {
        const now = received(conn)
        if (first && !conn.destroying) {
          // A home-network connection has a UDX of its own, whose packets are not in `arrived`.
          if (conn.rawStream?.udx === udx) arrived += now - bytes
          silent.set(conn, now)
          conn.sendKeepAlive()
        } else if (conn.destroying || now !== bytes) silent.delete(conn)
        else if (steps < STEPS || steps * STEP_MS < 8 * conn.rawStream.rtt) conn.sendKeepAlive()
        else {
          silent.delete(conn)
          if (Protomux.from(conn).opened({ protocol: CAST.protocol })) continue
          conn.once('close', () => redial(conn.remotePublicKey))
          conn.destroy()
        }
      }
      if (!silent.size) stop()
    }, STEP_MS)
    timer.unref?.()
  })
}
