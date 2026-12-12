// Pure normalizers for lightweight Channel Snapshots and Delegated Device Identity records
// stored inside the encrypted Account Autobee.
import { HEX64, cleanText } from './protocol.js'

export const MAX_SNAPSHOT_TITLE = 256
export const MAX_SNAPSHOT_ITEMS = 16

function clampNonNegInt(v, fallback = 0) {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

function normalizeSnapshotItem(item) {
  if (item === null || typeof item !== 'object') return null
  const id = cleanText(item.id || '', '').slice(0, 128)
  if (!id) return null
  const title = cleanText(item.title || id, id).slice(0, MAX_SNAPSHOT_TITLE)
  const rawYear =
    item.year !== undefined && item.year !== null && String(item.year).trim() !== ''
      ? String(item.year).trim().slice(0, 8)
      : null
  const kind = cleanText(item.kind || '', '').slice(0, 32)
  const duration = clampNonNegInt(item.duration, 0)
  const rawBlobs = typeof item.blobs === 'string' ? item.blobs.trim().toLowerCase() : ''
  const blobs = HEX64.test(rawBlobs) ? rawBlobs : ''
  return { id, title, year: rawYear, kind, duration, blobs }
}

export function normalizeChannelSnapshot(channelHex, obj, now, normalizeTsMs) {
  const key = String(channelHex || '')
    .trim()
    .toLowerCase()
  if (!HEX64.test(key)) throw new Error('Channel snapshot key must be 64 hex characters')
  const src = obj !== null && typeof obj === 'object' ? obj : {}
  const rawLatest = Array.isArray(src.latest) ? src.latest : []
  const latest = []
  for (const item of rawLatest) {
    if (latest.length >= MAX_SNAPSHOT_ITEMS) break
    const clean = normalizeSnapshotItem(item)
    if (clean) latest.push(clean)
  }
  return {
    key,
    title: cleanText(src.title || '', '').slice(0, MAX_SNAPSHOT_TITLE),
    count: clampNonNegInt(src.count, latest.length),
    updatedAt: normalizeTsMs(src.updatedAt, now),
    latest
  }
}

export function normalizeDeviceValue(writerHex, obj, now, normalizeTsMs) {
  const acc =
    typeof obj.accountWriterKey === 'string' ? obj.accountWriterKey.trim().toLowerCase() : ''
  return {
    key: writerHex,
    name: cleanText(obj.name || ''),
    ...(HEX64.test(acc) ? { accountWriterKey: acc } : {}),
    updatedAt: normalizeTsMs(obj.updatedAt, now)
  }
}

export function normalizeShelfValue(keyPeer, obj, now, normalizeTsMs) {
  const peer = cleanText(obj.peer || keyPeer).trim() || keyPeer
  const out = {
    peer,
    label: cleanText(obj.label || peer),
    visitedAt: normalizeTsMs(obj.visitedAt ?? obj.updatedAt, now)
  }
  if (
    obj.trackCount != null &&
    Number.isFinite(Number(obj.trackCount)) &&
    Number(obj.trackCount) >= 0
  ) {
    out.trackCount = Math.floor(Number(obj.trackCount))
  }
  if (
    obj.folderCount != null &&
    Number.isFinite(Number(obj.folderCount)) &&
    Number(obj.folderCount) >= 0
  ) {
    out.folderCount = Math.floor(Number(obj.folderCount))
  }
  return out
}

export function normalizeDeviceIdentityValue(devicePubHex, obj, now, normalizeTsMs) {
  const devicePublicKey = String(devicePubHex || '')
    .trim()
    .toLowerCase()
  if (!HEX64.test(devicePublicKey)) {
    throw new Error('Device identity key must be 64 hex characters')
  }
  const src = obj !== null && typeof obj === 'object' ? obj : {}
  const rawWriter = typeof src.writerKey === 'string' ? src.writerKey.trim().toLowerCase() : ''
  const writerKey = HEX64.test(rawWriter) ? rawWriter : ''
  const proof = src.proof !== null && typeof src.proof === 'object' ? src.proof : null
  return {
    devicePublicKey,
    writerKey,
    name: cleanText(src.name || '').slice(0, 128),
    proof,
    isActive: src.isActive !== false,
    updatedAt: normalizeTsMs(src.updatedAt, now)
  }
}
