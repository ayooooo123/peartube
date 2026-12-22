import b4a from 'b4a'
import hypercoreCrypto from 'hypercore-crypto'
import { HEX64, str } from '../protocol.js'
import { SEARCH_TOPIC } from '../search.js'

const MAX_TRIES = 16 // keys from the search topic that one connect tries
const LOOKUP_MS = 10_000 // the lookup of those keys ends after this

// The keys of up to `MAX_TRIES` peers that announce the search topic. The lookup dials none of them.
async function* announcers(dht) {
  const lookup = dht.lookup(SEARCH_TOPIC)
  const timer = setTimeout(() => lookup.destroy(), LOOKUP_MS)
  const seen = new Set()
  try {
    for await (const { peers } of lookup) {
      for (const { publicKey } of peers) {
        const hex = b4a.toString(publicKey, 'hex')
        if (seen.has(hex)) continue
        seen.add(hex)
        yield hex
        if (seen.size >= MAX_TRIES) return
      }
    }
  } finally {
    clearTimeout(timer)
    lookup.destroy()
  }
}

// Connects to the Home relay at the LAN endpoint that its own status gave. `key` is its peer key from that status, and
// then the only one tried. An older relay names none: `lastKey` (the key it had before) and then the keys that announce
// the search topic are tried at that endpoint alone, one at a time. `channels` are the channels the relay carries.
// Resolves to the connection or null.
export async function connectHomeRelay(ctx, { host, port, key, lastKey, channels }) {
  const topics = channels
    .filter((k) => str(k, HEX64))
    .map((k) => hypercoreCrypto.discoveryKey(b4a.from(k, 'hex')))
  const dial = (hex) => ctx.net.dialHome(hex, { host, port, topics })
  if (key) return dial(key)
  const known = lastKey ? await dial(lastKey) : null
  if (known) return known
  for await (const hex of announcers(ctx.net.swarm.dht)) {
    if (ctx.life.closing || !ctx.net.lan) return null
    const conn = hex === lastKey ? null : await dial(hex)
    if (conn) return conn
  }
  return null
}
