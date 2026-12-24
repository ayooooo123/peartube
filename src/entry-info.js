// What one library file holds and how well it streams here, for `GET /v1/entries/info` (src/http.js) and the
// `entries.info` command (src/peer-commands.js).
import b4a from 'b4a'
import { createMediaSessionManager } from './media-session.js'
import { mediaInfo } from './resolution.js'

const READ_TIMEOUT_MS = 4000
const REPLY_WAIT_MS = 3000
const noop = () => {}

async function within(ms, promise) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Header read timed out')), ms)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

// Reads the header from the file's own core through a probe media session, so it needs no blob server (phones run
// none) and a locked file is refused before any core opens, as `mediaOpen` does.
async function readHeader(node, key, entry) {
  const sessions = createMediaSessionManager({
    getStore: node.openStoreSession,
    resolveBlob: node.resolveBlob,
    findEntry: async () => entry,
    windowBytes: 0
  })
  const untrack = node.trackRead?.(entry.blobs)
  const opening = sessions.open({ key, purpose: 'probe' })
  try {
    const { handle, size } = await within(READ_TIMEOUT_MS, opening)
    return await mediaInfo(async (start, end) => {
      const length = Math.min(end + 1, size) - start
      if (length <= 0) throw new Error('Read past the end of the file')
      const chunks = []
      const reading = sessions.readStream(
        { handle, offset: start, length, chunkBytes: length },
        (chunk) => {
          chunks.push(chunk)
        }
      )
      await within(READ_TIMEOUT_MS, reading)
      const bytes = b4a.concat(chunks)
      if (bytes.length < length) throw new Error('Header read closed early')
      return bytes
    })
  } finally {
    // An open that outlived its time limit still gets its session closed when it lands. Closing ends a pending read.
    opening
      .then(({ handle }) => sessions.close(handle))
      .catch(noop)
      .finally(() => untrack?.())
  }
}

// The query names the file; the host and port change with the address the client reached.
const searchOf = (streamUrl) => (streamUrl ? new URL(streamUrl).search : '')

function createEntryInfo() {
  // What each file holds (container, duration, tracks), read once from its header. A header that could not be
  // read is tried again after 10 minutes, or when the owner asks: it may not have been reachable yet. At most 512
  // files; the oldest goes.
  const headers = new Map()

  // `id` is the query of the file's stream URL, or its place in its core on a node that hands out no URLs.
  const idOf = (entry, streamUrl) =>
    searchOf(streamUrl) ||
    `${entry.blobs}:${entry.blob.blockOffset}:${entry.blob.byteOffset}:${entry.blob.byteLength}`

  // `load` starts the header read when none is kept. The promise never rejects: no header is null. `retry` reads
  // again after a failed read, but joins one that still runs (`info` is undefined).
  function media(id, load, retry = false) {
    const known = headers.get(id)
    const failed = known?.info === null
    if (known && (known.info || (Date.now() - known.at < 600000 && !(retry && failed))))
      return known.promise
    const record = { at: Date.now(), info: undefined }
    record.promise = load()
      .catch(() => null)
      .then((info) => {
        record.info = info
        return info
      })
    if (headers.size >= 512) headers.delete(headers.keys().next().value)
    headers.set(id, record)
    return record.promise
  }

  const wasRead = (id) => Boolean(headers.get(id)?.info)

  async function isHeldOrOpen(node, entry, streamUrl) {
    if (wasRead(idOf(entry, streamUrl))) return true
    if (node.entryHealth(entry).open) return true
    return (await node.heldBytes(entry)) >= entry.size
  }

  // What a file holds (container, duration, tracks) and how well it streams here now. Privacy rules:
  // - The header is read only when this node holds the whole file, already has its core open (it is playing or
  //   being served), or read it before. Otherwise reading it would open the core, which tells every connected peer
  //   and the DHT that this node wants the title, so `mediaDeferred` says so and `read` does it on purpose.
  // - Live numbers (`health`) and `read` only for the node's owner. They are counts, never peer keys.
  // A header still on its way over the network after 3 s leaves `media` out; the next call finds it.
  async function info(node, key, { owner = false, read = false } = {}) {
    const entry = key ? await node.findEntry(key) : null
    if (!entry?.blobs || !entry.blob)
      throw Object.assign(new Error('No such entry'), { status: 404 })
    const streamUrl = node.streamUrl(entry)
    const readable = (await isHeldOrOpen(node, entry, streamUrl)) || (owner && read)
    let found
    if (readable) {
      let timer
      found = await Promise.race([
        media(idOf(entry, streamUrl), () => readHeader(node, key, entry), owner && read),
        new Promise((resolve) => {
          timer = setTimeout(resolve, REPLY_WAIT_MS)
        })
      ])
      clearTimeout(timer)
    }
    return {
      media: found,
      mediaDeferred: !readable,
      ...(owner ? { health: node.entryHealth(entry) } : {})
    }
  }

  return { info, isHeldOrOpen, media, wasRead }
}

// One set of kept headers per peer state, so the HTTP routes and the in-process commands agree on what was read.
const byState = new WeakMap()
export function entryInfoOf(state) {
  let found = byState.get(state)
  if (!found) byState.set(state, (found = createEntryInfo()))
  return found
}
