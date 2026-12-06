// Private 0600 configuration store for external streaming providers, indexers, Usenet,
// direct torrent fallback, ranking preferences, and home relay handoff.
// Secrets are never returned in API views and never written to Corestore; they sync across
// linked devices solely via the encrypted Account Autobee (`external:config`).
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DEFAULT_RANKING } from './release-parser.js'

export const DEBRID_TYPES = new Set([
  'realdebrid',
  'torbox',
  'alldebrid',
  'premiumize',
  'debridlink',
  'torrin'
])
export const INDEXER_TYPES = new Set(['stremio', 'torznab', 'newznab', 'zilean', 'nyaa'])
const MAX_ITEMS = 32
const HTTP_URL = /^https?:\/\/[^\s]+$/i
const VALID_RES = new Set(['2160p', '1080p', '720p', '480p'])
const KEEP_SECRET = '__KEEP__'

function bad(msg) {
  return Object.assign(new Error(msg), { status: 400 })
}

function cleanStr(v, max = 256) {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

function cleanUrl(v, field) {
  const s = cleanStr(v, 1024).replace(/\/+$/, '')
  if (!s) return ''
  if (!HTTP_URL.test(s)) throw bad(`${field} must be an http(s) URL`)
  return s
}

function maskSecret(secret) {
  const s = String(secret || '')
  if (!s) return ''
  if (s.length <= 6) return '••••••'
  return `${s.slice(0, 3)}••••${s.slice(-3)}`
}

function defaultTorrentCacheMaxMb() {
  const p = globalThis.Bare?.platform || process.platform
  return p === 'ios' || p === 'android' ? 512 : 2048
}

function parseNonNegNumber(val, field) {
  if (typeof val !== 'number' && typeof val !== 'string')
    throw bad(`${field} must be a non-negative number`)
  if (typeof val === 'string' && !val.trim()) throw bad(`${field} must be a non-negative number`)
  const n = Number(val)
  if (!Number.isFinite(n) || n < 0) throw bad(`${field} must be a non-negative number`)
  return n === 0 ? 0 : n
}

function defaultConfig() {
  return {
    version: 1,
    allowExternalOverClearnet: false,
    shareMagnetIndex: true,
    tmdbApiKey: '',
    debrid: [],
    debridCleared: false,
    indexers: [],
    indexersCleared: false,
    usenet: {
      servers: [],
      bridge: { enabled: false, type: 'nzbdav', url: '', apiKey: '' }
    },
    torrent: {
      enabled: true,
      engineUrl: '',
      cacheMaxMb: defaultTorrentCacheMaxMb(),
      maxConnections: 64,
      seedingEnabled: false,
      maxUploadKbps: 0,
      seedRatioLimit: 1.0,
      dhtEnabled: true
    },
    homeRelay: {
      enabled: false,
      url: '',
      apiToken: ''
    },
    ranking: { ...DEFAULT_RANKING },
    updatedAt: 0
  }
}

function normalizeDebridList(list, prevList) {
  if (!Array.isArray(list) || list.length > MAX_ITEMS) throw bad('debrid must be a list')
  const prevById = new Map((prevList || []).map((x) => [x.id, x]))
  return list.map((raw, idx) => {
    const type = cleanStr(raw?.type, 32).toLowerCase()
    if (!DEBRID_TYPES.has(type)) throw bad(`Unsupported debrid provider: ${type || 'empty'}`)
    const id = cleanStr(raw?.id, 64) || randomUUID()
    const prev = prevById.get(id)
    const rawKey = typeof raw?.apiKey === 'string' ? raw.apiKey.trim() : ''
    let apiKey = rawKey
    if (
      rawKey === KEEP_SECRET ||
      (!rawKey && raw?.keepSecret !== false && prev?.apiKey && raw?.clearKey !== true)
    ) {
      apiKey = prev?.apiKey || ''
    }
    return {
      id,
      type,
      name: cleanStr(raw?.name, 80) || type,
      enabled: raw?.enabled !== false,
      priority: Number.isFinite(Number(raw?.priority)) ? Number(raw.priority) : idx,
      apiKey: apiKey.slice(0, 512),
      baseUrl: cleanUrl(raw?.baseUrl, `${type}.baseUrl`),
      autoClearQueue: Boolean(raw?.autoClearQueue)
    }
  })
}

function normalizeIndexerList(list, prevList) {
  if (!Array.isArray(list) || list.length > MAX_ITEMS) throw bad('indexers must be a list')
  const prevById = new Map((prevList || []).map((x) => [x.id, x]))
  return list.map((raw, idx) => {
    const type = cleanStr(raw?.type, 32).toLowerCase()
    if (!INDEXER_TYPES.has(type)) throw bad(`Unsupported indexer type: ${type || 'empty'}`)
    const id = cleanStr(raw?.id, 64) || randomUUID()
    const prev = prevById.get(id)
    const rawKey = typeof raw?.apiKey === 'string' ? raw.apiKey.trim() : ''
    let apiKey = rawKey
    if (
      rawKey === KEEP_SECRET ||
      (!rawKey && raw?.keepSecret !== false && prev?.apiKey && raw?.clearKey !== true)
    ) {
      apiKey = prev?.apiKey || ''
    }
    const url = cleanUrl(raw?.url, `${type}.url`)
    if (!url && type !== 'nyaa') throw bad(`${type} indexer requires a URL`)
    return {
      id,
      type,
      preset: cleanStr(raw?.preset, 32).toLowerCase(),
      name: cleanStr(raw?.name, 80) || cleanStr(raw?.preset, 32) || type,
      enabled: raw?.enabled !== false,
      priority: Number.isFinite(Number(raw?.priority)) ? Number(raw.priority) : idx,
      url: url || 'https://nyaa.si',
      apiKey: apiKey.slice(0, 512),
      categories: cleanStr(raw?.categories, 128)
    }
  })
}

function normalizeUsenet(raw, prev) {
  const serversIn = Array.isArray(raw?.servers) ? raw.servers : prev?.servers || []
  if (serversIn.length > MAX_ITEMS) throw bad('usenet.servers too large')
  const prevById = new Map((prev?.servers || []).map((s) => [s.id, s]))
  const servers = serversIn.map((s) => {
    const id = cleanStr(s?.id, 64) || randomUUID()
    const old = prevById.get(id)
    const host = cleanStr(s?.host, 253)
    if (!host) throw bad('usenet server requires host')
    const port = Number(s?.port) || (s?.tls !== false ? 563 : 119)
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw bad('usenet port must be 1-65535')
    const rawPass = typeof s?.password === 'string' ? s.password : ''
    let password = rawPass
    if (rawPass === KEEP_SECRET || (!rawPass && old?.password && s?.clearPassword !== true)) {
      password = old?.password || ''
    }
    return {
      id,
      name: cleanStr(s?.name, 80) || host,
      enabled: s?.enabled !== false,
      host,
      port,
      tls: s?.tls !== false,
      username: cleanStr(s?.username, 128),
      password: password.slice(0, 512),
      connections: Math.min(32, Math.max(1, Number(s?.connections) || 4))
    }
  })
  const bIn = raw?.bridge || prev?.bridge || {}
  const prevB = prev?.bridge || {}
  const rawBKey = typeof bIn.apiKey === 'string' ? bIn.apiKey.trim() : ''
  let bKey = rawBKey
  if (rawBKey === KEEP_SECRET || (!rawBKey && prevB.apiKey && bIn.clearKey !== true))
    bKey = prevB.apiKey || ''
  return {
    servers,
    bridge: {
      enabled: Boolean(bIn.enabled),
      type: cleanStr(bIn.type, 32).toLowerCase() || 'nzbdav',
      url: cleanUrl(bIn.url, 'usenet.bridge.url'),
      apiKey: bKey.slice(0, 512)
    }
  }
}

function normalizeRanking(raw, prev) {
  const src = { ...DEFAULT_RANKING, ...prev, ...raw }
  const maxRes = VALID_RES.has(src.maxResolution) ? src.maxResolution : '2160p'
  const toTerms = (list) =>
    (Array.isArray(list) ? list : [])
      .map((x) => cleanStr(x, 64))
      .filter(Boolean)
      .slice(0, 32)
  return {
    maxResolution: maxRes,
    preferCached: src.preferCached !== false,
    preferHdr: src.preferHdr !== false,
    preferRemux: Boolean(src.preferRemux),
    maxSizeGb: Math.max(0, Math.min(500, Number(src.maxSizeGb) || 0)),
    minSizeMb: Math.max(0, Math.min(50000, Number(src.minSizeMb) || 0)),
    excludeCam: src.excludeCam !== false,
    exclude3d: src.exclude3d !== false,
    preferredTerms: toTerms(src.preferredTerms),
    excludedTerms: toTerms(src.excludedTerms)
  }
}

function normalizeTorrent(raw, prev) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('torrent must be an object')
  const has = (k) => Object.hasOwn(raw, k)
  const clampInt = (n, min, max) => Math.max(min, Math.min(max, Math.round(n)))
  const prevSeedRatio =
    Number.isFinite(prev.seedRatioLimit) && prev.seedRatioLimit >= 0
      ? Math.min(100, prev.seedRatioLimit)
      : 1.0
  return {
    enabled: has('enabled') ? Boolean(raw.enabled) : Boolean(prev.enabled),
    engineUrl: has('engineUrl')
      ? cleanUrl(raw.engineUrl, 'torrent.engineUrl')
      : prev.engineUrl || '',
    cacheMaxMb: has('cacheMaxMb')
      ? clampInt(parseNonNegNumber(raw.cacheMaxMb, 'torrent.cacheMaxMb'), 64, 32768)
      : clampInt(Number(prev.cacheMaxMb) || defaultTorrentCacheMaxMb(), 64, 32768),
    maxConnections: has('maxConnections')
      ? clampInt(parseNonNegNumber(raw.maxConnections, 'torrent.maxConnections'), 8, 256)
      : clampInt(Number(prev.maxConnections) || 64, 8, 256),
    seedingEnabled: has('seedingEnabled')
      ? Boolean(raw.seedingEnabled)
      : Boolean(prev.seedingEnabled),
    maxUploadKbps: has('maxUploadKbps')
      ? clampInt(parseNonNegNumber(raw.maxUploadKbps, 'torrent.maxUploadKbps'), 0, 1_000_000)
      : clampInt(Number(prev.maxUploadKbps) || 0, 0, 1_000_000),
    seedRatioLimit: has('seedRatioLimit')
      ? Math.max(0, Math.min(100, parseNonNegNumber(raw.seedRatioLimit, 'torrent.seedRatioLimit')))
      : prevSeedRatio,
    dhtEnabled: has('dhtEnabled') ? Boolean(raw.dhtEnabled) : Boolean(prev.dhtEnabled)
  }
}

function redactConfig(cfg) {
  return {
    version: cfg.version,
    allowExternalOverClearnet: Boolean(cfg.allowExternalOverClearnet),
    shareMagnetIndex: cfg.shareMagnetIndex !== false,
    hasTmdbApiKey: Boolean(cfg.tmdbApiKey),
    tmdbApiKeyPreview: maskSecret(cfg.tmdbApiKey),
    debrid: cfg.debrid.map(({ apiKey, ...rest }) => ({
      ...rest,
      hasApiKey: Boolean(apiKey),
      apiKeyPreview: maskSecret(apiKey)
    })),
    indexers: cfg.indexers.map(({ apiKey, ...rest }) => ({
      ...rest,
      hasApiKey: Boolean(apiKey),
      apiKeyPreview: maskSecret(apiKey)
    })),
    usenet: {
      servers: cfg.usenet.servers.map(({ password, ...rest }) => ({
        ...rest,
        hasPassword: Boolean(password)
      })),
      bridge: {
        enabled: Boolean(cfg.usenet.bridge.enabled),
        type: cfg.usenet.bridge.type,
        url: cfg.usenet.bridge.url,
        hasApiKey: Boolean(cfg.usenet.bridge.apiKey),
        apiKeyPreview: maskSecret(cfg.usenet.bridge.apiKey)
      }
    },
    torrent: { ...cfg.torrent },
    homeRelay: {
      enabled: Boolean(cfg.homeRelay.enabled),
      url: cfg.homeRelay.url,
      hasApiToken: Boolean(cfg.homeRelay.apiToken),
      apiTokenPreview: maskSecret(cfg.homeRelay.apiToken)
    },
    ranking: { ...cfg.ranking },
    updatedAt: cfg.updatedAt || 0
  }
}

function hasProviderData(cfg) {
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

function resolveClearedFlag(list, patch, { curCleared, clearKey, legacyKey, explicitUpdate }) {
  if (list.length > 0) return false
  if (Object.hasOwn(patch, clearKey)) return Boolean(patch[clearKey])
  if (Object.hasOwn(patch, legacyKey)) return Boolean(patch[legacyKey])
  return explicitUpdate ? true : Boolean(curCleared)
}

export function createExternalStore(storage, { legacyStorageDirs = [], onError = null } = {}) {
  const file = join(storage, 'external-providers.json')

  function readConfigFile(path) {
    if (!existsSync(path)) return null
    try {
      const text = readFileSync(path, 'utf8')
      if (!text.trim()) return null
      const raw = JSON.parse(text)
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return mergeUpdate(defaultConfig(), raw, { explicitUpdate: false })
      }
    } catch (err) {
      void err
    }
    return null
  }

  function persistState(nextState) {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`
    try {
      writeFileSync(tmp, JSON.stringify(nextState, null, 2) + '\n', { mode: 0o600 })
      renameSync(tmp, file)
    } catch (err) {
      try {
        rmSync(tmp, { force: true })
      } catch (cleanupErr) {
        void cleanupErr
      }
      throw err
    }
  }

  function mergeUpdate(cur, patch, { explicitUpdate = true } = {}) {
    const next = { ...cur }
    if (Object.hasOwn(patch, 'allowExternalOverClearnet')) {
      next.allowExternalOverClearnet = Boolean(patch.allowExternalOverClearnet)
    }
    if (Object.hasOwn(patch, 'shareMagnetIndex')) {
      next.shareMagnetIndex = Boolean(patch.shareMagnetIndex)
    }
    if (Object.hasOwn(patch, 'tmdbApiKey')) {
      const k = typeof patch.tmdbApiKey === 'string' ? patch.tmdbApiKey.trim() : ''
      if (k !== KEEP_SECRET) next.tmdbApiKey = k.slice(0, 256)
    }
    if (Object.hasOwn(patch, 'debrid')) {
      next.debrid = normalizeDebridList(patch.debrid, cur.debrid)
      next.debridCleared = resolveClearedFlag(next.debrid, patch, {
        curCleared: cur.debridCleared,
        clearKey: 'debridCleared',
        legacyKey: 'clearDebrid',
        explicitUpdate
      })
    } else if (Object.hasOwn(patch, 'debridCleared') || Object.hasOwn(patch, 'clearDebrid')) {
      next.debridCleared =
        next.debrid.length > 0 ? false : Boolean(patch.debridCleared ?? patch.clearDebrid)
    }
    if (Object.hasOwn(patch, 'indexers')) {
      next.indexers = normalizeIndexerList(patch.indexers, cur.indexers)
      next.indexersCleared = resolveClearedFlag(next.indexers, patch, {
        curCleared: cur.indexersCleared,
        clearKey: 'indexersCleared',
        legacyKey: 'clearIndexers',
        explicitUpdate
      })
    } else if (Object.hasOwn(patch, 'indexersCleared') || Object.hasOwn(patch, 'clearIndexers')) {
      next.indexersCleared =
        next.indexers.length > 0 ? false : Boolean(patch.indexersCleared ?? patch.clearIndexers)
    }
    if (Object.hasOwn(patch, 'usenet')) next.usenet = normalizeUsenet(patch.usenet, cur.usenet)
    if (Object.hasOwn(patch, 'torrent')) {
      next.torrent = normalizeTorrent(patch.torrent, cur.torrent)
    }
    if (Object.hasOwn(patch, 'homeRelay')) {
      const hr = patch.homeRelay || {}
      const rawTok = typeof hr.apiToken === 'string' ? hr.apiToken.trim() : ''
      let apiToken = rawTok
      if (
        rawTok === KEEP_SECRET ||
        (!rawTok && cur.homeRelay?.apiToken && hr.clearToken !== true)
      ) {
        apiToken = cur.homeRelay.apiToken
      }
      next.homeRelay = {
        enabled: Boolean(hr.enabled),
        url: cleanUrl(hr.url, 'homeRelay.url'),
        apiToken: apiToken.slice(0, 512)
      }
    }
    if (Object.hasOwn(patch, 'ranking')) next.ranking = normalizeRanking(patch.ranking, cur.ranking)
    next.updatedAt = Number(patch.updatedAt) || Date.now()
    return next
  }

  let state = defaultConfig()
  let hasPrimaryOnDisk = false
  let lastMigrationError = null

  const loaded = readConfigFile(file)
  if (loaded) {
    state = loaded
    hasPrimaryOnDisk = true
  }

  function recoverLegacyStorage(dirs = []) {
    if (!Array.isArray(dirs) || dirs.length === 0) return false
    const seen = new Set([storage])
    const candidates = []
    for (const dir of dirs) {
      if (!dir || seen.has(dir)) continue
      seen.add(dir)
      const parsed = readConfigFile(join(dir, 'external-providers.json'))
      if (parsed) candidates.push(parsed)
    }
    if (candidates.length === 0) return false

    let next = state
    let changed = false
    if (!hasPrimaryOnDisk) {
      const chosen = candidates.find((c) => hasProviderData(c)) || candidates[0]
      next = {
        ...chosen,
        debrid: chosen.debrid.map((d) => ({ ...d })),
        indexers: chosen.indexers.map((ix) => ({ ...ix }))
      }
      changed = true
    }
    for (const cand of candidates) {
      if (next.debrid.length === 0 && !next.debridCleared && cand.debrid.length > 0) {
        next = { ...next, debrid: cand.debrid.map((d) => ({ ...d })), debridCleared: false }
        changed = true
      }
      if (next.indexers.length === 0 && !next.indexersCleared && cand.indexers.length > 0) {
        next = { ...next, indexers: cand.indexers.map((ix) => ({ ...ix })), indexersCleared: false }
        changed = true
      }
    }
    if (!changed) return false
    if (hasPrimaryOnDisk) {
      next = { ...next, updatedAt: Math.max(Number(next.updatedAt) || 0, Date.now()) }
    }
    persistState(next)
    state = next
    hasPrimaryOnDisk = true
    lastMigrationError = null
    return true
  }

  if (Array.isArray(legacyStorageDirs) && legacyStorageDirs.length > 0) {
    try {
      recoverLegacyStorage(legacyStorageDirs)
    } catch (err) {
      lastMigrationError = err
      if (typeof onError === 'function') onError(err)
      else console.error('Failed to migrate external-providers.json:', err?.message || err)
    }
  }

  return {
    get: () => state,
    view: () => redactConfig(state),
    getMigrationError: () => lastMigrationError,
    recoverLegacyStorage,
    update(patch) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch))
        throw bad('Config patch must be an object')
      const next = mergeUpdate(state, patch, { explicitUpdate: true })
      persistState(next)
      state = next
      hasPrimaryOnDisk = true
      return redactConfig(state)
    },
    exportForSync() {
      return JSON.parse(JSON.stringify(state))
    },
    importFromSync(remote) {
      if (!remote || typeof remote !== 'object' || Array.isArray(remote)) return false
      const remoteAt = Number(remote.updatedAt) || 0
      if (remoteAt && state.updatedAt && remoteAt <= state.updatedAt) return false
      let next
      try {
        next = mergeUpdate(defaultConfig(), remote, { explicitUpdate: false })
      } catch (err) {
        void err
        return false
      }
      const clearDebrid = remote.debridCleared === true || remote.clearDebrid === true
      const clearIndexers = remote.indexersCleared === true || remote.clearIndexers === true
      if (state.debrid.length > 0 && next.debrid.length === 0 && !clearDebrid) {
        next.debrid = state.debrid.map((d) => ({ ...d }))
        next.debridCleared = false
      } else if (next.debrid.length === 0 && clearDebrid) {
        next.debridCleared = true
      }
      if (state.indexers.length > 0 && next.indexers.length === 0 && !clearIndexers) {
        next.indexers = state.indexers.map((ix) => ({ ...ix }))
        next.indexersCleared = false
      } else if (next.indexers.length === 0 && clearIndexers) {
        next.indexersCleared = true
      }
      persistState(next)
      state = next
      hasPrimaryOnDisk = true
      return true
    }
  }
}
