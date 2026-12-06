import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export function hasProviderData(cfg) {
  return Boolean(
    cfg &&
    (cfg.debrid.length > 0 ||
      cfg.indexers.length > 0 ||
      cfg.usenet.servers.length > 0 ||
      cfg.usenet.bridge.apiKey ||
      cfg.usenet.bridge.url ||
      cfg.homeRelay.apiToken ||
      cfg.homeRelay.url ||
      cfg.tmdbApiKey)
  )
}

export function resolveClearedFlag(
  list,
  patch,
  { curCleared, clearKey, legacyKey, explicitUpdate }
) {
  if (list.length > 0) return false
  if (Object.hasOwn(patch, clearKey)) return Boolean(patch[clearKey])
  if (Object.hasOwn(patch, legacyKey)) return Boolean(patch[legacyKey])
  return explicitUpdate ? true : Boolean(curCleared)
}

export function inspectConfigFile(path, parseConfig) {
  if (!existsSync(path)) return { status: 'uninitialized', config: null, error: null }
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (err) {
    return {
      status: 'corrupt',
      config: null,
      error: new Error(`Failed to read ${path}: ${err?.message || err}`)
    }
  }
  if (!text.trim()) return { status: 'uninitialized', config: null, error: null }
  let raw
  try {
    raw = JSON.parse(text)
  } catch (err) {
    return {
      status: 'corrupt',
      config: null,
      error: new Error(`Malformed JSON in ${path}: ${err?.message || err}`)
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      status: 'corrupt',
      config: null,
      error: new Error(`Invalid external config root in ${path}: expected JSON object`)
    }
  }
  try {
    return { status: 'loaded', config: parseConfig(raw), error: null }
  } catch (err) {
    return {
      status: 'corrupt',
      config: null,
      error: new Error(`Invalid external config in ${path}: ${err?.message || err}`)
    }
  }
}

export function collectLegacyCandidates(storage, dirs, parseConfig) {
  const seen = new Set([storage])
  const candidates = []
  for (const dir of dirs) {
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    const inspected = inspectConfigFile(join(dir, 'external-providers.json'), parseConfig)
    if (inspected.status === 'loaded') candidates.push(inspected.config)
  }
  return candidates
}

export function mergeLegacyCandidates(state, hasPrimaryOnDisk, candidates) {
  if (candidates.length === 0) return null
  let next = state
  let changed = false
  let recoveredAt = 0
  if (!hasPrimaryOnDisk) {
    const chosen = candidates.find((c) => hasProviderData(c)) || candidates[0]
    next = {
      ...chosen,
      debrid: chosen.debrid.map((d) => ({ ...d })),
      indexers: chosen.indexers.map((ix) => ({ ...ix }))
    }
    recoveredAt = Math.max(recoveredAt, Number(chosen.updatedAt) || 0)
    changed = true
  }
  for (const cand of candidates) {
    if (next.debrid.length === 0 && !next.debridCleared && cand.debrid.length > 0) {
      next = { ...next, debrid: cand.debrid.map((d) => ({ ...d })), debridCleared: false }
      recoveredAt = Math.max(recoveredAt, Number(cand.updatedAt) || 0)
      changed = true
    }
    if (next.indexers.length === 0 && !next.indexersCleared && cand.indexers.length > 0) {
      next = { ...next, indexers: cand.indexers.map((ix) => ({ ...ix })), indexersCleared: false }
      recoveredAt = Math.max(recoveredAt, Number(cand.updatedAt) || 0)
      changed = true
    }
  }
  if (!changed) return null
  if (hasPrimaryOnDisk) {
    const currentAt = Number(state.updatedAt) || 0
    next = { ...next, updatedAt: Math.max(Date.now(), currentAt + 1, recoveredAt) }
  }
  return next
}

function reconcileSyncedList(localList, localCleared, incomingList, { remoteClear, canClear }) {
  if (incomingList.length > 0) return { list: incomingList, cleared: false }
  if (canClear && remoteClear) return { list: [], cleared: true }
  if (localList.length > 0) {
    return { list: localList.map((item) => ({ ...item })), cleared: false }
  }
  return { list: [], cleared: Boolean(localCleared) }
}

export function reconcileSyncImport(state, remote, parseConfig) {
  if (!remote || typeof remote !== 'object' || Array.isArray(remote)) return null
  const rawRemoteAt = Number(remote.updatedAt)
  const remoteAt = Number.isFinite(rawRemoteAt) && rawRemoteAt > 0 ? rawRemoteAt : 0
  const localAt = Number(state.updatedAt) || 0
  if (remoteAt > 0 && localAt > 0 && remoteAt <= localAt) return null
  let next
  try {
    next = parseConfig(remote)
  } catch (err) {
    void err
    return null
  }
  const remoteClearDebrid = remote.debridCleared === true || remote.clearDebrid === true
  const remoteClearIndexers = remote.indexersCleared === true || remote.clearIndexers === true
  const canClear = remoteAt > 0 && remoteAt > localAt
  if (!canClear && (remoteClearDebrid || remoteClearIndexers) && !hasProviderData(next)) {
    return null
  }
  const debrid = reconcileSyncedList(state.debrid, state.debridCleared, next.debrid, {
    remoteClear: remoteClearDebrid,
    canClear
  })
  const indexers = reconcileSyncedList(state.indexers, state.indexersCleared, next.indexers, {
    remoteClear: remoteClearIndexers,
    canClear
  })
  next.debrid = debrid.list
  next.debridCleared = debrid.cleared
  next.indexers = indexers.list
  next.indexersCleared = indexers.cleared
  next.updatedAt = remoteAt > 0 ? remoteAt : localAt
  return next
}
