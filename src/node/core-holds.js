import hypercoreCrypto from 'hypercore-crypto'
import { addMapSet, delMapSet, toHex } from './replication-scopes.js'

// A peer that asks for a core by discovery key while this node purges it opens a second core on the half-deleted
// storage. Its header has no key, Hypercore throws a TypeError, and safety-catch turns that into a process crash.
// Each purge of a core that peers can request runs inside `withCoreHeld`: it refuses new weak opens and waits for the
// in-flight ones, which then share the core that the purge closes.
export function createCoreHolds() {
  const held = new Map() // discHex -> hold count
  const opening = new Map() // discHex -> Set<Promise> of in-flight weak opens

  // Resolves true when the weak open finished and no purge holds the core; a held core must not get a new session.
  async function openUnheld(discHex, ready) {
    addMapSet(opening, discHex, ready)
    try {
      await ready
      return !held.has(discHex)
    } finally {
      delMapSet(opening, discHex, ready)
    }
  }

  async function withCoreHeld(key, fn) {
    const discHex = toHex(hypercoreCrypto.discoveryKey(key))
    held.set(discHex, (held.get(discHex) || 0) + 1)
    try {
      const inflight = opening.get(discHex)
      if (inflight) await Promise.allSettled(inflight)
      return await fn()
    } finally {
      const n = held.get(discHex) - 1
      if (n > 0) held.set(discHex, n)
      else held.delete(discHex)
    }
  }

  return { isHeld: (discHex) => held.has(discHex), openUnheld, withCoreHeld }
}
