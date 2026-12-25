import { join } from 'node:path'
import { readJsonState } from '../state-file.js'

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

// Settings that stay empty until a person fills them in. `clearedFields` in the config names those that a
// person emptied again, so a synced record from a device that never had a value clears nothing.
const FILLED_FIELDS = [
  'tmdbApiKey',
  'usenet.servers',
  'usenet.bridge.url',
  'usenet.bridge.apiKey',
  'torrent.engineUrl',
  'homeRelay.url',
  'homeRelay.apiToken',
  'ranking.preferredTerms',
  'ranking.excludedTerms'
]

function isEmptyField(cfg, field) {
  return field.split('.').reduce((node, key) => node[key], cfg).length === 0
}

export function listClearedFields(next, cur, marked) {
  return FILLED_FIELDS.filter(
    (field) =>
      isEmptyField(next, field) &&
      (!isEmptyField(cur, field) || (Array.isArray(marked) && marked.includes(field)))
  )
}

export function inspectConfigFile(path, parseConfig) {
  let raw
  try {
    raw = readJsonState(path, {
      onMissing: () => null,
      quarantine: false,
      allowEmpty: true,
      validate: (val) => Boolean(val && typeof val === 'object' && !Array.isArray(val))
    })
  } catch (err) {
    return { status: 'corrupt', config: null, error: err }
  }
  if (raw === null) return { status: 'uninitialized', config: null, error: null }
  try {
    return { status: 'loaded', config: parseConfig(raw), error: null }
  } catch (err) {
    // Re-read with a failing validator so state-file records the write block for this corrupt config.
    try {
      readJsonState(path, { onMissing: () => null, quarantine: false, validate: () => false })
    } catch (blockErr) {
      return {
        status: 'corrupt',
        config: null,
        error: new Error(`Invalid external config in ${path}: ${err?.message || err}`, {
          cause: blockErr
        })
      }
    }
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

function keepFilledFields(next, state, remoteCleared) {
  const keep = (field) =>
    isEmptyField(next, field) && !isEmptyField(state, field) && !remoteCleared.includes(field)
  if (keep('tmdbApiKey')) next.tmdbApiKey = state.tmdbApiKey
  if (keep('usenet.servers')) next.usenet.servers = state.usenet.servers
  if (keep('torrent.engineUrl')) next.torrent.engineUrl = state.torrent.engineUrl
  if (keep('ranking.preferredTerms')) next.ranking.preferredTerms = state.ranking.preferredTerms
  if (keep('ranking.excludedTerms')) next.ranking.excludedTerms = state.ranking.excludedTerms
  // The on switch belongs to its address, and a secret is only kept for the address it was entered for.
  const { bridge } = state.usenet
  if (keep('usenet.bridge.url')) {
    next.usenet.bridge = { ...bridge, apiKey: next.usenet.bridge.apiKey }
  }
  if (keep('usenet.bridge.apiKey') && next.usenet.bridge.url === bridge.url) {
    next.usenet.bridge.apiKey = bridge.apiKey
  }
  if (keep('homeRelay.url')) {
    next.homeRelay = { ...state.homeRelay, apiToken: next.homeRelay.apiToken }
  }
  if (keep('homeRelay.apiToken') && next.homeRelay.url === state.homeRelay.url) {
    next.homeRelay.apiToken = state.homeRelay.apiToken
  }
}

export function reconcileSyncImport(state, remote, parseConfig) {
  if (!remote || typeof remote !== 'object' || Array.isArray(remote)) return null
  const rawRemoteAt = Number(remote.updatedAt)
  const remoteAt = Number.isFinite(rawRemoteAt) && rawRemoteAt > 0 ? rawRemoteAt : 0
  const localAt = Number(state.updatedAt) || 0
  if (remoteAt > 0 && localAt > 0 && remoteAt <= localAt) return null
  let next
  try {
    // A setting that the record does not have keeps its value here. Lists and secrets start empty, so that
    // the rules below decide about them.
    next = parseConfig(remote, {
      ...state,
      debrid: [],
      debridCleared: false,
      indexers: [],
      indexersCleared: false,
      usenet: { servers: [], bridge: { ...state.usenet.bridge, apiKey: '' } },
      homeRelay: { ...state.homeRelay, apiToken: '' }
    })
  } catch (err) {
    void err
    return null
  }
  const canClear = remoteAt > 0 && remoteAt > localAt
  const debrid = reconcileSyncedList(state.debrid, state.debridCleared, next.debrid, {
    remoteClear: remote.debridCleared === true || remote.clearDebrid === true,
    canClear
  })
  const indexers = reconcileSyncedList(state.indexers, state.indexersCleared, next.indexers, {
    remoteClear: remote.indexersCleared === true || remote.clearIndexers === true,
    canClear
  })
  next.debrid = debrid.list
  next.debridCleared = debrid.cleared
  next.indexers = indexers.list
  next.indexersCleared = indexers.cleared
  const remoteCleared = canClear && Array.isArray(remote.clearedFields) ? remote.clearedFields : []
  keepFilledFields(next, state, remoteCleared)
  next.clearedFields = listClearedFields(next, next, [...state.clearedFields, ...remoteCleared])
  next.updatedAt = remoteAt > 0 ? remoteAt : localAt
  if (JSON.stringify(next) === JSON.stringify(state)) return null
  return next
}
