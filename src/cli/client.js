import { loopback } from './transport.js'

function fields(obj, names) {
  const out = {}
  for (const key of names) if (Object.hasOwn(obj, key)) out[key] = obj[key]
  return out
}

// Never return identity access URIs, epoch keys, provider credentials, or stream links to a log consumer.
export const publicIdentity = (id) =>
  fields(id, [
    'channel',
    'founded',
    'writer',
    'role',
    'writable',
    'guest',
    'epoch',
    'mnemonicSet',
    'vaultConfigured',
    'vaultLocked'
  ])

export function capabilities(view) {
  const result = fields(view, [
    'ready',
    'torrentAvailable',
    'torrentMode',
    'indexerCount',
    'p2pMagnetIndex',
    'debridCount',
    'usenetReady',
    'homeRelayConfigured'
  ])
  if (view.torrent) {
    result.torrent = fields(view.torrent, [
      'available',
      'enabled',
      'mode',
      'activeTorrents',
      'cacheBytes',
      'cacheMaxBytes',
      'seedingEnabled'
    ])
  }
  return result
}

const entryFields = [
  'key',
  'id',
  'title',
  'source',
  'size',
  'cachedBytes',
  'copyBytes',
  'pinned',
  'local',
  'locked',
  'open',
  'seeders',
  'swarmState',
  'playable'
]
const summary = (entry) => fields(entry, entryFields)
// The catalog marks a kept copy local only once complete. Partial bytes alone cannot prove eligibility.
const isCache = (e) =>
  e.local === false &&
  e.pinned === false &&
  Number.isSafeInteger(e.size) &&
  e.size > 0 &&
  Number.isSafeInteger(e.cachedBytes) &&
  e.cachedBytes >= e.size

export function cacheCandidate(entries, key) {
  if (typeof key !== 'string' || !key.trim()) throw new Error('An exact catalog key is required')
  const entry = entries.find((e) => e.key === key)
  if (!entry) throw new Error('No matching catalog entry')
  if (entry.local !== false || entry.pinned !== false) {
    throw new Error('Refusing saved, pinned or unclassified content')
  }
  if (!isCache(entry)) throw new Error('No complete cache entry; partial copies may be saved')
  return summary(entry)
}

export function createClient(options) {
  const { json: request, probe } = loopback(options)
  const status = () => request('/v1/status')
  async function entries(params = {}) {
    const { results } = await request('/v1/entries?' + new URLSearchParams(params))
    if (!Array.isArray(results)) throw new Error('Invalid catalog response')
    return results
  }

  async function evict(key, { apply = false } = {}) {
    const entry = cacheCandidate(await entries(), key)
    if (apply !== true) return { dryRun: true, entry }
    // A stock relay implements the keyed form of cache/clear. The CLI daemon never exposes bulk clear.
    const peer = await status()
    const { clearedBytes, reclaimedBytes } =
      peer.cliVersion === 1
        ? await request('/v1/cli/evict?' + new URLSearchParams({ key }), 'POST')
        : await request('/v1/cache/clear', 'POST', { key })
    if (!Number.isSafeInteger(clearedBytes) || clearedBytes <= 0) {
      throw new Error('Engine cleared nothing; entry protected, in use or no longer cached')
    }
    return { dryRun: false, key, clearedBytes, reclaimedBytes }
  }

  return {
    status,
    identity: async () => publicIdentity(await request('/v1/identity')),
    async stats() {
      const s = await status()
      return {
        ...fields(s, [
          'peers',
          'lanPeers',
          'rxBytes',
          'txBytes',
          'downBps',
          'upBps',
          'rtt',
          'retransmits',
          'inflightBlocks',
          'routes',
          'reciprocity',
          'blobBytes',
          'cachedBytes',
          'pinnedBytes',
          'cacheMaxBytes'
        ]),
        telemetry: s.telemetry ?? null
      }
    },
    async dht() {
      const { telemetry } = await status()
      if (!telemetry?.dht) throw new Error('DHT telemetry unavailable on this peer')
      return telemetry.dht
    },
    async peers() {
      const s = await status()
      return s.cliVersion === 1 ? request('/v1/cli/peers') : fields(s, ['peers', 'lanPeers'])
    },
    async routes() {
      const { routes } = await status()
      if (!routes) throw new Error('Route counters unavailable on this peer')
      return routes
    },
    channels: () => request('/v1/sources'),
    catalog: async (params) => ({ results: (await entries(params)).map(summary) }),
    storage: () => request('/v1/cli/storage'),
    async cores(key) {
      const { seedable } = await request('/v1/cli/cores')
      if (key === undefined) return { seedable }
      const core = seedable.find((c) => c.key === key)
      if (!core) throw new Error('No matching seedable core')
      return core
    },
    blob: (key) => request('/v1/cli/blob?' + new URLSearchParams({ key })),
    cache: async () => ({ entries: (await entries()).filter(isCache).map(summary) }),
    saved: async () => ({
      entries: (await entries()).filter((e) => e.local || e.pinned).map(summary)
    }),
    pins: () => request('/v1/cli/pins'),
    torrent: async () => capabilities((await request('/v1/external/config')).capabilities),
    diagnostics: () => request('/v1/diagnostics'),
    async discover() {
      const { items, errors, updatedAt } = await request('/v1/discover/feed')
      return {
        items: items.map((e) => fields(e, ['id', 'title', 'source', 'publishedAt', 'inLibrary'])),
        errors: errors.length,
        updatedAt
      }
    },
    evict,
    async probe(key) {
      const entry = (await entries()).find((e) => e.key === key)
      if (!entry?.streamUrl || entry.locked) throw new Error('Entry unavailable or locked')
      return probe(entry)
    }
  }
}
