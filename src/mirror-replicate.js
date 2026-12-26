import { parseUri } from './protocol.js'
import { createReplicaTransfer } from './mirror-transfer.js'

export function registerReplication({
  node,
  storage,
  traffic,
  replicate,
  replicateMinFreeBytes,
  replicateMbps,
  replicateStallMs,
  replicateConcurrency,
  register,
  onchange,
  isClosed
}) {
  let allowReplicateKeys = null
  let replicateEnabled = false
  function setReplicate(value) {
    allowReplicateKeys =
      Array.isArray(value) && value.length
        ? new Set(value.map((k) => String(k).trim().toLowerCase()).filter(Boolean))
        : null
    replicateEnabled =
      Boolean(value) && (!Array.isArray(value) || Boolean(allowReplicateKeys?.size))
  }
  setReplicate(replicate)
  const deadReplicaCores = new Map()
  let replicating = false
  let replicateRerun = false
  const repState = {
    replicatedEntries: 0,
    totalEntries: 0,
    replicatedBytes: 0,
    targetBytes: 0,
    activeSlices: 0,
    activeTitles: [],
    skippedDiskFull: 0,
    skippedUnavailable: 0
  }

  const transfer = createReplicaTransfer({ node, storage, traffic, replicateMbps, isClosed })
  const {
    freeDiskBytes,
    pruneUnreferencedReplicaBlocks,
    countLocal,
    peersBusy,
    downloadReplicaSlice
  } = transfer

  async function runReplicatePass(payload = {}) {
    const minFreeBytes =
      payload?.minFreeBytes != null ? Number(payload.minFreeBytes) : replicateMinFreeBytes
    const stallMs = payload?.stallMs != null ? Number(payload.stallMs) : replicateStallMs
    const filterSet =
      Array.isArray(payload?.sources) && payload.sources.length
        ? new Set(payload.sources.map((k) => String(k).trim().toLowerCase()))
        : allowReplicateKeys
    const baseItems = await node.search()
    const channelSources =
      node.listSources?.().filter((s) => s.kind === 'channel' && !s.writable) || []
    const channelItems = (
      await Promise.all(
        channelSources.map((s) => node.search(null, { source: s.key }).catch(() => []))
      )
    ).flat()
    const allItems = [...baseItems, ...channelItems]
    const sliceMap = new Map()
    for (const item of allItems) {
      if (item.local || !item.magnetUrl) continue
      let parsed
      try {
        parsed = parseUri(item.magnetUrl)
      } catch {
        continue
      }
      const entry = parsed?.entry
      const b = entry?.blob
      if (!entry?.blobs || !b || !(b.blockLength > 0)) continue
      const tag = `${entry.blobs}:${b.blockOffset}:${b.blockLength}`
      let rec = sliceMap.get(tag)
      if (!rec) {
        rec = {
          tag,
          id: item.id,
          title: item.title || item.id,
          size: item.size || b.byteLength || 0,
          blobs: entry.blobs,
          blockOffset: b.blockOffset,
          blockLength: b.blockLength,
          inChannel: false,
          owners: new Set([entry.blobs])
        }
        sliceMap.set(tag, rec)
      }
      if (item.source) rec.owners.add(String(item.source).toLowerCase())
      if (item.sourceKind === 'channel') rec.inChannel = true
      if (
        typeof item.key === 'string' &&
        !item.key.startsWith('channel:') &&
        !item.key.startsWith('watch/')
      ) {
        const rawKey = item.key.replace(/^tracker:[0-9a-f]{64}\//i, '')
        const writer = rawKey.split('/')[1]
        if (writer) rec.owners.add(writer.toLowerCase())
      }
    }
    const slices = [...sliceMap.values()].filter(
      (s) => !filterSet || [...s.owners].some((o) => filterSet.has(o))
    )
    repState.totalEntries = slices.length
    repState.targetBytes = slices.reduce((sum, s) => sum + s.size, 0)
    let doneEntries = 0
    let doneBytes = 0
    let skippedFull = 0
    let skippedDead = 0
    let prunedOnce = false
    let inflightMissingBytes = 0
    const pending = []
    // One core at a time. The node keeps 24 film cores open and closes the oldest (`blobCore`), so a pass
    // that opened its whole library first held a closed session for every core but the newest 24: a closed
    // session reports length 0, and once Hypercore lets that core's peer go, a download through it gets no
    // block. Each core is opened once here and its slices are counted while that session is open; the worker
    // takes the core again at the slice's turn.
    const byCore = new Map()
    for (const s of slices) {
      const list = byCore.get(s.blobs)
      if (list) list.push(s)
      else byCore.set(s.blobs, [s])
    }
    for (const [hex, list] of byCore) {
      if (isClosed()) break
      const core = await node.blobCore(hex).catch(() => null)
      if (!core) {
        skippedDead += list.length
        continue
      }
      for (const s of list) {
        const have = await countLocal(core, s.blockOffset, s.blockLength)
        if (have >= s.blockLength) {
          doneEntries++
          doneBytes += s.size
          continue
        }
        if (have > 0) doneBytes += Math.min(s.size, Math.round((have / s.blockLength) * s.size))
        // A slice whose length this node knows, or that a connected peer has, goes before one that nothing vouches for.
        s.known =
          core.length >= s.blockOffset + s.blockLength ||
          Boolean(core.peers?.some((p) => (p.remoteLength || 0) > s.blockOffset))
        pending.push(s)
      }
    }
    pending.sort((a, b) => {
      if (a.inChannel !== b.inChannel) return a.inChannel ? -1 : 1
      if (a.known !== b.known) return a.known ? -1 : 1
      return a.blobs.localeCompare(b.blobs) || a.blockOffset - b.blockOffset
    })

    repState.replicatedEntries = doneEntries
    repState.replicatedBytes = doneBytes
    repState.skippedDiskFull = 0
    repState.skippedUnavailable = skippedDead

    let idx = 0
    const activeTitles = new Set()
    const lookedUp = new Map() // core key -> slices of this pass that look it up now
    const workerCount = Math.max(1, Math.min(replicateConcurrency, pending.length))
    async function worker() {
      // Switching replication off stops every worker at its next slice.
      while (!isClosed() && replicateEnabled) {
        const s = pending[idx++]
        if (!s) break
        const now = Date.now()
        if ((deadReplicaCores.get(s.blobs) || 0) > now) {
          skippedDead++
          repState.skippedUnavailable = skippedDead
          continue
        }
        // The node may have closed the session that the count used: take the core again.
        let core = await node.blobCore(s.blobs).catch(() => null)
        if (!core) {
          skippedDead++
          repState.skippedUnavailable = skippedDead
          continue
        }
        const have = await countLocal(core, s.blockOffset, s.blockLength)
        if (have >= s.blockLength) {
          doneEntries++
          repState.replicatedEntries = doneEntries
          continue
        }
        const priorPartial =
          have > 0 ? Math.min(s.size, Math.round((have / s.blockLength) * s.size)) : 0
        const missingBytes = Math.max(0, s.size - priorPartial)
        if (freeDiskBytes() - inflightMissingBytes - missingBytes < minFreeBytes) {
          if (!prunedOnce) {
            prunedOnce = true
            await pruneUnreferencedReplicaBlocks(allItems)
            // The prune opens every listed core, so the node may have closed this one.
            core = await node.blobCore(s.blobs).catch(() => null)
            if (!core) {
              skippedDead++
              repState.skippedUnavailable = skippedDead
              continue
            }
          }
          if (freeDiskBytes() - inflightMissingBytes - missingBytes < minFreeBytes) {
            skippedFull++
            repState.skippedDiskFull = skippedFull
            continue
          }
        }
        inflightMissingBytes += missingBytes
        const label = `${s.id} · ${s.title}`
        activeTitles.add(label)
        repState.activeSlices = activeTitles.size
        repState.activeTitles = [...activeTitles]
        let reportedDelta = 0
        let looked = false
        // Peers of this node's own channels serve a core they hold, with no topic. A slice that gets nothing
        // from them is looked up by its core's topic, so a holder outside those channels is found. A slice
        // that a connected peer serves is never looked up.
        const lookUp = () => {
          if (looked) return
          looked = true
          lookedUp.set(s.blobs, (lookedUp.get(s.blobs) || 0) + 1)
          node.lookupContent?.(s.blobs)
        }
        try {
          const res = await downloadReplicaSlice(core, s, {
            minFreeBytes,
            stallMs,
            onProgress: (nowHave) => {
              const curBytes =
                nowHave >= s.blockLength
                  ? s.size
                  : Math.min(s.size, Math.round((nowHave / s.blockLength) * s.size))
              const nextDelta = Math.max(0, curBytes - priorPartial)
              if (nextDelta > reportedDelta) {
                doneBytes += nextDelta - reportedDelta
                reportedDelta = nextDelta
                repState.replicatedBytes = doneBytes
              }
            },
            onQuiet: lookUp
          })
          const afterHave = await countLocal(core, s.blockOffset, s.blockLength)
          let afterBytes = 0
          if (afterHave >= s.blockLength) afterBytes = s.size
          else if (afterHave > 0) {
            afterBytes = Math.min(s.size, Math.round((afterHave / s.blockLength) * s.size))
          }
          const finalDelta = Math.max(0, afterBytes - priorPartial)
          if (finalDelta > reportedDelta) {
            doneBytes += finalDelta - reportedDelta
            repState.replicatedBytes = doneBytes
          }
          if (res.ok) {
            doneEntries++
            repState.replicatedEntries = doneEntries
            deadReplicaCores.delete(s.blobs)
            onchange?.()
          } else if (res.reason === 'stalled') {
            const st = node.status()
            const hasAnyPeers = st.peers + st.lanPeers > 0
            deadReplicaCores.set(s.blobs, Date.now() + (hasAnyPeers ? 5 * 60_000 : 15_000))
            skippedDead++
            repState.skippedUnavailable = skippedDead
          } else if (res.reason === 'disk_full') {
            skippedFull++
            repState.skippedDiskFull = skippedFull
          }
        } finally {
          inflightMissingBytes = Math.max(0, inflightMissingBytes - missingBytes)
          activeTitles.delete(label)
          repState.activeSlices = activeTitles.size
          repState.activeTitles = [...activeTitles]
          // The lookup ends with the slice. What this node announces is not touched.
          if (looked) {
            const left = lookedUp.get(s.blobs) - 1
            if (left > 0) lookedUp.set(s.blobs, left)
            else {
              lookedUp.delete(s.blobs)
              node.releaseContent?.(s.blobs)
            }
          }
        }
      }
    }
    if (pending.length > 0) {
      await Promise.all(Array.from({ length: workerCount }, () => worker()))
    }
    return {
      totalEntries: slices.length,
      replicatedEntries: doneEntries,
      replicatedBytes: doneBytes,
      targetBytes: repState.targetBytes,
      freeDiskBytes: freeDiskBytes(),
      skippedDiskFull: skippedFull,
      skippedUnavailable: skippedDead
    }
  }

  register({
    name: 'p2p-replicate',
    description:
      'Replicates remote Hyperblobs slices across P2P/LAN up to a free-disk reserve with zero duplicate catalog entries',
    async run(payload) {
      if (!replicateEnabled) return { running: false, ...this.info() }
      if (replicating) {
        replicateRerun = true
        return { running: true, ...this.info() }
      }
      replicating = true
      try {
        let result
        do {
          replicateRerun = false
          result = await runReplicatePass(payload)
        } while (replicateRerun && replicateEnabled && !isClosed() && !payload?.once)
        return result
      } finally {
        replicating = false
      }
    },
    async poll() {
      if (!replicateEnabled || replicating) return null
      return this.run({})
    },
    async stop() {
      transfer.stop()
    },
    info: () => ({
      enabled: replicateEnabled,
      replicating,
      minFreeBytes: replicateMinFreeBytes,
      freeDiskBytes: freeDiskBytes(),
      waitingForViewers: peersBusy(),
      ...repState
    })
  })

  return {
    enabled: () => replicateEnabled,
    configure(rep, minFree, mbps) {
      if (Number.isFinite(minFree)) replicateMinFreeBytes = minFree
      transfer.setRate(mbps)
      if (rep === undefined) return
      const was = replicateEnabled
      setReplicate(rep)
      if (was && !replicateEnabled) transfer.stop()
    }
  }
}
