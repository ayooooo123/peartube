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
