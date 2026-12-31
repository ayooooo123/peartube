// After a network change (Wi-Fi to mobile data), closes the open connections that died with the old network, and dials
// their peers again. Hyperswarm sends a keepalive on a network change but closes nothing, and it never dials a peer
// that it still counts as connected, so a film waited 8 to 13 s for the old connection to time out.
//
// Nothing runs here until the DHT reports a change. Then each open connection gets a keepalive every STEP_MS. libudx
// on the other side acknowledges those packets itself, so a peer with an older app answers too, and one received byte
// keeps a connection for good. The first byte counts are taken one step after the change: packets of the old network
// can still wait in the socket until then.
//
// A silent connection proves nothing while the network itself is down. So each step also pings a few DHT nodes, and
// counts only when one of these pings was answered: a late reply to an older request does not count. A connection is
// closed after STEPS such steps without a byte, or after eight of its round trips when that is longer: on a link that
// lost 10% of the packets each way, the slowest of 5,200 answers from a live connection took 3.5 s. Steps are counted,
// not time: packets that waited through a sleep or a blocked event loop are read before the next step. A further
// change starts again from zero.
//
// These are never closed here, and time out as before:
// - one that carries cast control or a pairing, because closing it would end the cast or the pairing;
// - one whose peer the swarm would not dial again: only a connection that can be replaced is given up early.
import b4a from 'b4a'
import Protomux from 'protomux'
import { CAST, PAIR, PAIR_CANDIDATE } from '../../spec/protocols.js'
import { PRIVATE } from '../lan.js'
import { joinPeer, leavePeer } from './peer-refs.js'

const STEP_MS = 500
const STEPS = 8
const PINGS = 3

const received = (conn) => conn.rawStream?.bytesReceived || 0

export function createLinkCheck({ swarm, conns, stopped }) {
  const { dht } = swarm
  let timer = null

  function stop() {
    clearInterval(timer)
    timer = null
  }

  // Asks the nodes heard last. One in the home network says nothing about the way to the internet. dht-rpc's retries
  // stay on: with a single try no answer slower than 1 s counts, and the DHT can take a slow network for a dead one.
  function ping(onanswer) {
    const nodes = dht.nodes.toArray({ reverse: true }).filter(({ host }) => !PRIVATE.test(host))
    for (const node of nodes.slice(0, PINGS)) dht.ping(node).then(onanswer, () => {})
  }

  function inSession(conn) {
    const mux = Protomux.from(conn)
    return [CAST, PAIR, PAIR_CANDIDATE].some(({ protocol }) => mux.opened({ protocol }))
  }

  // The swarm still looks for this peer itself. A topic that is only announced finds nobody. `_clientSessions` is a
  // private field of Hyperswarm: its public `isClient` stays true after the last lookup ends beside an announcement.
  function wanted(peer) {
    if (!peer || peer.banned) return false
    return (
      peer.explicit ||
      peer.topics.some((topic) => {
        const discovery = swarm.status(topic)
        return discovery?._clientSessions > 0 && !discovery.destroying
      })
    )
  }

  // One dial now, not after Hyperswarm's backoff. Leaving at once keeps the later retries as they were.
  function replace(conn) {
    const hex = b4a.toString(conn.remotePublicKey, 'hex')
    const peer = swarm.peers.get(hex)
    if (inSession(conn) || !wanted(peer)) return
    conn.once('close', () => {
      // The swarm has already dropped the record of a peer that had dialed us; a newer record counts first.
      if (stopped() || !wanted(swarm.peers.get(hex) ?? peer)) return
      joinPeer(swarm, 'link-check', hex)
      leavePeer(swarm, 'link-check', hex)
    })
    conn.destroy()
  }

  dht.on('network-change', () => {
    stop()
    const silent = new Map([...conns].map((conn) => [conn, null]))
    let answered = false
    let steps = 0
    timer = setInterval(() => {
      if (stopped()) return stop()
      if (answered) steps++
      answered = false
      for (const [conn, bytes] of silent) {
        const now = received(conn)
        if (conn.destroying || (bytes !== null && now !== bytes)) silent.delete(conn)
        else if (steps < STEPS || steps * STEP_MS < 8 * conn.rawStream.rtt) {
          silent.set(conn, now)
          conn.sendKeepAlive()
        } else {
          silent.delete(conn)
          replace(conn)
        }
      }
      if (!silent.size) return stop()
      ping(() => {
        answered = true
      })
    }, STEP_MS)
    timer.unref?.()
  })
}
