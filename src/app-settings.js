import { join } from 'node:path'
import { normalizeMnemonic, validateMnemonic } from './mnemonic.js'
import { HEX64, parseUri } from './protocol.js'

// The apps' settings.json, the same camelCase shape on the Mac, Android and iOS. Each app keeps the file; the
// worklet validates edits here and turns saved settings into node options, so the rules live once.
export const APP_SETTINGS_DEFAULTS = Object.freeze({
  tracker: '',
  mnemonic: '',
  sources: [],
  relayThrough: [],
  bootstrap: [],
  lanDiscovery: true,
  privateRouting: false,
  cacheMaxGb: 10,
  metaSources: [],
  p2pOnlyMetadata: false,
  seedFullMetadata: false
})

// Smallest volunteer cache a device may offer when it sets a limit.
export const MIN_CACHE_GB = 5

const list = (v, split) =>
  (Array.isArray(v) ? v : String(v ?? '').split(split))
    .map((s) => (typeof s === 'object' && s ? s : String(s).trim()))
    .filter(Boolean)

// A bootstrap node as dht-rpc reads it (parseNode): `host:port`, or `ip@host:port` to try that address first. It
// splits on ':' and keeps two parts, so a node has one ':' and a port of 1-65535, and an IPv6 address cannot be one
// (brackets are refused too: they are how an IPv6 address is written). The relay's settings (settings.js) call both
// functions, so the apps and the relay refuse the same nodes; `looksIPv6` only chooses the message.
const BOOTSTRAP_NODE = /^[^\s:[\]]+:(\d{1,5})$/
export function isBootstrapNode(s) {
  const port = Number(BOOTSTRAP_NODE.exec(s)?.[1])
  return port > 0 && port < 65536
}
export const looksIPv6 = (s) => s.includes('[') || s.indexOf(':') !== s.lastIndexOf(':')

// A followed channel as a settings field writes it: a 64-hex key, `channel:<key>` / `tracker:<key>`, a channel
// link, or a saved `{ key, alias }`.
function channelSpec(token) {
  if (token && typeof token === 'object')
    return { ...channelSpec(token.key), alias: String(token.alias || '') }
  const raw = String(token || '').trim()
  const short = raw.toLowerCase().match(/^(?:peartube:)?(?:channel|tracker):([0-9a-f]{64})$/)
  if (short) return { key: short[1], kind: 'channel', alias: '' }
  let parsed
  try {
    parsed = parseUri(raw)
  } catch {
    throw new Error(`Invalid key or peartube:// URI: ${raw}`)
  }
  if (parsed.action !== 'source') throw new Error(`Expected peartube://channel/..., got ${raw}`)
  return { key: parsed.key, kind: 'channel', alias: parsed.alias }
}

// A subscribed metadata channel as a settings field writes it: a 64-hex key, `meta:<key>`, a
// `peartube://meta/<key>` link, or a saved `{ key | uri }` object -> normalized 64-hex key.
function metaSourceKey(token) {
  if (typeof token === 'object' && token) return metaSourceKey(token.uri || token.key || '')
  const raw = String(token || '').trim()
  const lower = raw.toLowerCase()
  if (HEX64.test(lower)) return lower
  const short = lower.match(/^(?:peartube:)?meta:([0-9a-f]{64})$/)
  if (short) return short[1]
  let parsed
  try {
    parsed = parseUri(raw)
  } catch (err) {
    void err
    throw new Error(`Invalid metadata key or peartube://meta/ URI: ${raw}`)
  }
  if (parsed.action !== 'meta') throw new Error(`Expected peartube://meta/..., got ${raw}`)
  return parsed.key
}

// Raw fields (from a settings form: text or lists) or a saved settings.json, as complete settings. Throws the first
// field error, worded for the user. A form must name at least one channel; a first-run settings.json names none.
// `previous` is the settings being edited: a channel listed again without a name keeps the name it had.
export function normalizeAppSettings(raw = {}, { requireChannel = false, previous = null } = {}) {
  const tracker = raw.tracker ? channelSpec(raw.tracker).key : ''
  const mnemonic = normalizeMnemonic(raw.mnemonic)
  if (mnemonic && !validateMnemonic(mnemonic))
    throw new Error('Recovery phrase must be 12 or 24 English recovery words.')
  const known = new Map(
    (previous?.sources || []).map((s) => [String(s.key).toLowerCase(), String(s.alias || '')])
  )
  const sources = []
  for (const token of list(raw.sources, /[\r\n,]+/)) {
    const spec = channelSpec(token)
    if (!spec.alias) spec.alias = known.get(spec.key) || ''
    // A source equal to the tracker stays: addSource gives the node's own channel that name.
    if (!sources.some((s) => s.key === spec.key)) sources.push(spec)
  }
  const relayThrough = list(raw.relayThrough, /[\s,]+/).map((k) => String(k).toLowerCase())
  const badRelay = relayThrough.find((k) => !HEX64.test(k))
  if (badRelay) throw new Error(`Relay key ${badRelay} is not 64 hex characters.`)
  const bootstrap = list(raw.bootstrap, /[\s,]+/).map(String)
  const badNode = bootstrap.find((n) => !isBootstrapNode(n))
  if (badNode)
    throw new Error(
      `Bootstrap node ${badNode} is not host:port.${looksIPv6(badNode) ? ' IPv6 addresses are not supported.' : ''}`
    )
  const metaSources = []
  for (const token of list(raw.metaSources, /[\r\n,]+/)) {
    const key = metaSourceKey(token)
    if (!metaSources.includes(key)) metaSources.push(key)
  }
  if (requireChannel && !tracker && !mnemonic && !sources.length) {
    throw new Error('Add a channel key, a 12-word recovery phrase, or a peartube://channel/ link.')
  }
  // The volunteer cache is what this device lends the network: 0 means no limit, any other cap is at least 5 GB.
  const rawCacheGb = Math.max(0, Math.floor(Number(raw.cacheMaxGb) || 0))
  const cacheMaxGb =
    raw.cacheMaxGb === undefined || raw.cacheMaxGb === null || raw.cacheMaxGb === ''
      ? APP_SETTINGS_DEFAULTS.cacheMaxGb
      : rawCacheGb > 0
        ? Math.max(MIN_CACHE_GB, rawCacheGb)
        : 0
  return {
    tracker,
    mnemonic,
    sources,
    relayThrough,
    bootstrap,
    lanDiscovery:
      raw.lanDiscovery === undefined
        ? APP_SETTINGS_DEFAULTS.lanDiscovery
        : Boolean(raw.lanDiscovery),
    privateRouting: Boolean(raw.privateRouting),
    cacheMaxGb,
    metaSources,
    p2pOnlyMetadata: Boolean(raw.p2pOnlyMetadata),
    seedFullMetadata: Boolean(raw.seedFullMetadata)
  }
}

// Every app install uses one fixed node directory (`join(trackersDir, defaultFolder)`),
// regardless of `tracker`, `mnemonic`, or `masterSeed`.
export function nodeOptions(settings, { trackersDir, defaultFolder }) {
  const masterSeed =
    typeof settings.masterSeed === 'string' && HEX64.test(settings.masterSeed.trim().toLowerCase())
      ? settings.masterSeed.trim().toLowerCase()
      : null
  return {
    storage: join(trackersDir, defaultFolder),
    tracker: settings.tracker || null,
    mnemonic: settings.mnemonic || null,
    masterSeed,
    join: Boolean((settings.mnemonic || masterSeed) && !settings.tracker),
    sources: settings.sources,
    relayThrough: settings.relayThrough.length ? settings.relayThrough : null,
    bootstrap: settings.bootstrap.length ? settings.bootstrap : null,
    lan: settings.lanDiscovery,
    privateRouting: settings.privateRouting,
    cacheMaxGb: settings.cacheMaxGb,
    metaSources: Array.isArray(settings.metaSources) ? settings.metaSources : [],
    p2pOnlyMetadata: Boolean(settings.p2pOnlyMetadata),
    seedFullMetadata: Boolean(settings.seedFullMetadata)
  }
}
