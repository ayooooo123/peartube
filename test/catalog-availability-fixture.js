const SOURCE_KEY = '1'.repeat(64)

// Builds a catalog ctx whose in-memory swarm state is fixed per entry, so every
// (owned/cache, open, wholePeers, settled, rangesKnown) combination is deterministic and the listing can
// be proven to read only in-memory state: `entryHealth` reports all of them for the core that serves. The
// listed copy's own topic (`isDiscoverySettled`) can differ from it after a failover (`ownTopicSettled`). Any DHT lookup/announce/bucket join or core open during the listing is recorded
// (or throws), so the test fails if the availability fields ever provoke network traffic.
export function makeAvailabilityCtx(specs) {
  const rawEntries = specs.map((s, i) => ({ sub: `${s.id}/w/${i}:0`, entry: s.entry }))
  const primaryCache = { entries: rawEntries, byId: new Map(), discovered: [] }
  const ownedBlobs = new Map()
  const cachedBlobs = new Map()
  const health = new Map()
  const ownTopic = new Map()
  const cachedByHex = new Map()
  for (const s of specs) {
    const hex = s.entry.blobs
    if (s.owned) ownedBlobs.set(hex, {})
    if (!s.owned && s.cached > 0) cachedBlobs.set(hex, { blocks: 1, length: 1 })
    health.set(hex, {
      open: s.open,
      wholePeers: s.wholePeers,
      discoverySettled: s.settled,
      rangesKnown: s.rangesKnown
    })
    ownTopic.set(hex, s.ownTopicSettled ?? s.settled)
    cachedByHex.set(hex, s.cached)
  }
  const calls = { entryHealth: 0, lookups: [] }
  const ctx = {
    channel: {
      primaryKey: SOURCE_KEY,
      primaryCache,
      usePrimary: () => true,
      hasEntries: () => rawEntries.length > 0,
      refreshPrimaryCache: async () => {},
      viewEpoch: () => 1,
      bumpView: () => {}
    },
    sources: {
      extraSources: new Map(),
      listSources: () => [],
      refreshSourceCache: async () => {},
      wakeSource: async () => null
    },
    storage: {
      coreStorage: { getInfos: async (discs) => discs.map(() => null) },
      store: {
        get: () => {
          throw new Error('unexpected core open in unit test')
        }
      }
    },
    blobs: {
      ownedBlobs,
      slotSet: new Set(),
      blobCores: new Map(),
      cachedBlobs,
      absentDisc: new Set(),
      blobDisc: (hex) => ({ hex, buf: Buffer.from(hex, 'hex') }),
      resolveVideoKey: () => null,
      entryCachedBytes: async (core, entry) => cachedByHex.get(entry.blobs) || 0,
      isHeldBlob: () => false,
      isPinnedKey: () => false,
      setAlternates: () => {},
      entryHealth: (entry) => {
        calls.entryHealth++
        return health.get(entry.blobs) || { open: false, wholePeers: 0 }
      },
      blobCore: () => {
        throw new Error('catalog listing must not open a core')
      },
      streamUrl: (entry) => `http://127.0.0.1:8175/?key=${entry.blobs}&len=${entry.blob.byteLength}`
    },
    net: {
      offerCopy: () => {},
      isDiscoverySettled: (hex) => ownTopic.get(hex) === true,
      lookupContent: () => {
        calls.lookups.push('lookupContent')
      },
      wantContent: () => {
        calls.lookups.push('wantContent')
      },
      announceContent: () => {
        calls.lookups.push('announceContent')
      },
      joinContentBucket: () => {
        calls.lookups.push('joinContentBucket')
      },
      refreshOverlayTopic: () => {
        calls.lookups.push('refreshOverlayTopic')
      }
    },
    replication: { registerKey: () => {} },
    life: { closing: false },
    update: () => {}
  }
  return { ctx, calls }
}
