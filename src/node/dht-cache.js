import { isIPv4 } from 'node:net'
import { join } from 'node:path'
import { logger } from '#logger'
import { clearStateFileBlock, readJsonState, writeJsonState } from '../state-file.js'

const DHT_CACHE_FILE = 'dht-nodes.json'
const MAX_DHT_NODES = 64

function isValidNode(entry) {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    typeof entry.host === 'string' &&
    isIPv4(entry.host.trim()) &&
    entry.host.trim() !== '0.0.0.0' &&
    Number.isInteger(entry.port) &&
    entry.port > 0 &&
    entry.port <= 65535
  )
}

function sanitizeNodes(list) {
  if (!Array.isArray(list)) return []
  const out = []
  const seen = new Set()
  for (const entry of list) {
    if (!isValidNode(entry)) continue
    const host = entry.host.trim()
    const id = host + ':' + entry.port
    if (seen.has(id)) continue
    seen.add(id)
    out.push({ host, port: entry.port })
    if (out.length >= MAX_DHT_NODES) break
  }
  return out
}

export function loadDhtNodes(storageDir) {
  if (typeof storageDir !== 'string' || storageDir.length === 0) return []
  const file = join(storageDir, DHT_CACHE_FILE)
  try {
    const parsed = readJsonState(file, { onMissing: () => [] })
    return sanitizeNodes(parsed)
  } catch (err) {
    if (err?.code === 'STATE_FILE_CORRUPT' && err.quarantinePath) clearStateFileBlock(file)
    logger.debug('dht-cache load failed:', err?.message || err)
    return []
  }
}

export function saveDhtNodes(storageDir, dht) {
  if (typeof storageDir !== 'string' || storageDir.length === 0) return 0
  if (typeof dht?.toArray !== 'function') return 0
  try {
    const nodes = sanitizeNodes(dht.toArray({ limit: MAX_DHT_NODES }))
    if (nodes.length === 0) return 0
    const file = join(storageDir, DHT_CACHE_FILE)
    writeJsonState(file, nodes, { mode: 0o600, spaces: 0 })
    return nodes.length
  } catch (err) {
    logger.debug('dht-cache save failed:', err?.message || err)
    return 0
  }
}
