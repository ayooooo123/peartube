// Direct peer joins on a swarm, by the part of the node that made each one (its owner): the node API (`node`),
// cast (`cast:<n>` for each channel to a receiver, `cast:holder`), the relay (`relay`) and each pairing dial (its LAN
// topic name). The swarm leaves a peer only when its last owner leaves it. This holds on the public swarm and on the
// private overlay alike: the owners are kept here, not read back from the swarm, whose `peers` map the private
// overlay does not have.
import b4a from 'b4a'

const owned = new WeakMap() // swarm -> Map(peer key hex -> Set(owner))

function ownersOf(swarm) {
  let peers = owned.get(swarm)
  if (!peers) owned.set(swarm, (peers = new Map()))
  return peers
}

// `owner` names the peer without dialing it yet (a LAN-first join dials it later).
export function namePeer(swarm, owner, keyHex) {
  const hex = keyHex.toLowerCase()
  const peers = ownersOf(swarm)
  let owners = peers.get(hex)
  if (!owners) peers.set(hex, (owners = new Set()))
  owners.add(owner)
}

// `owner` joins the peer: the swarm dials it until its last owner leaves it.
export function joinPeer(swarm, owner, keyHex) {
  namePeer(swarm, owner, keyHex)
  try {
    swarm.joinPeer(b4a.from(keyHex, 'hex'))
    // ast-grep-ignore: js-no-empty-catch -- peer join may be skipped if already joined
  } catch {}
}

// `owner` no longer needs the peer. The swarm leaves it when no other owner still joins it; an owner that did not
// join the peer leaves nothing. An open connection stays.
export function leavePeer(swarm, owner, keyHex) {
  const hex = keyHex.toLowerCase()
  const peers = owned.get(swarm)
  const owners = peers?.get(hex)
  if (!owners?.delete(owner) || owners.size) return
  peers.delete(hex)
  try {
    swarm.leavePeer?.(b4a.from(keyHex, 'hex'))
    // ast-grep-ignore: js-no-empty-catch -- the swarm may already be destroyed
  } catch {}
}
