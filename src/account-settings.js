// The account values for settings, shelves and devices: soulseek:config, prefs:network, shelf:<peer>
// and device:<writer>, with the timestamp rule every account value uses. account-sync.js canonicalizes the key.
import { isBootstrapNode } from './app-settings.js'
import { HEX64, cleanText } from './protocol.js'
// Seconds-since-epoch timestamps become milliseconds; anything not a positive number takes the fallback.
export function normalizeTsMs(ts, fallbackMs = 0) {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return fallbackMs
  if (n >= 1e9 && n < 1e11) return Math.floor(n * 1000)
  return Math.floor(n)
}

function uniqueFiltered(arr, mapFn, keepFn) {
  if (!Array.isArray(arr)) return []
  const out = []
  const seen = new Set()
  for (const raw of arr) {
    const s = mapFn(raw)
    if (!s || !keepFn(s) || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

export const uniqueHex64List = (arr) =>
  uniqueFiltered(
    arr,
    (r) => (typeof r === 'string' ? r.trim().toLowerCase() : ''),
    (s) => HEX64.test(s)
  )
export const uniqueBootstrapList = (arr) =>
  uniqueFiltered(arr, (r) => (typeof r === 'string' ? r.trim() : ''), isBootstrapNode)

export function normalizeSoulseekValue(obj, now) {
  const username = cleanText(obj.username ?? obj.user ?? '').trim()
  const password =
    typeof obj.password === 'string' && obj.password.length > 0 ? obj.password : undefined
  const server = typeof obj.server === 'string' ? obj.server.trim() : ''
  const sharePublicMusic = Boolean(obj.sharePublicMusic ?? obj.share)
  return {
    username,
    ...(password !== undefined ? { password } : {}),
    server,
    sharePublicMusic,
    updatedAt: normalizeTsMs(obj.updatedAt, now)
  }
}

export function normalizeShelfValue(keyPeer, obj, now) {
  const peer = cleanText(obj.peer || keyPeer).trim() || keyPeer
  const out = {
    peer,
    label: cleanText(obj.label || peer),
    visitedAt: normalizeTsMs(obj.visitedAt ?? obj.updatedAt, now)
  }
  if (
    obj.trackCount !== undefined &&
    obj.trackCount !== null &&
    Number.isFinite(Number(obj.trackCount)) &&
    Number(obj.trackCount) >= 0
  ) {
    out.trackCount = Math.floor(Number(obj.trackCount))
  }
  if (
    obj.folderCount !== undefined &&
    obj.folderCount !== null &&
    Number.isFinite(Number(obj.folderCount)) &&
    Number(obj.folderCount) >= 0
  ) {
    out.folderCount = Math.floor(Number(obj.folderCount))
  }
  return out
}

export function normalizeNetworkPrefsValue(obj, now) {
  return {
    privateRouting: Boolean(obj.privateRouting),
    relayThrough: uniqueHex64List(obj.relayThrough),
    bootstrap: uniqueBootstrapList(obj.bootstrap),
    updatedAt: normalizeTsMs(obj.updatedAt, now)
  }
}

export function normalizeDeviceValue(writerHex, obj, now) {
  const acc =
    typeof obj.accountWriterKey === 'string' ? obj.accountWriterKey.trim().toLowerCase() : ''
  return {
    key: writerHex,
    name: cleanText(obj.name || ''),
    ...(HEX64.test(acc) ? { accountWriterKey: acc } : {}),
    updatedAt: normalizeTsMs(obj.updatedAt, now)
  }
}
