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
    entry.host.length > 0 &&
    Number.isInteger(entry.port) &&
    entry.port > 0 &&
    entry.port <= 65535
  )
}

function sanitizeNodes(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const entry of list) {
    if (!isValidNode(entry)) continue
    out.push({ host: entry.host, port: entry.port })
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
    clearStateFileBlock(file)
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
    clearStateFileBlock(file)
    writeJsonState(file, nodes, { mode: 0o600, spaces: 0 })
    return nodes.length
  } catch (err) {
    logger.debug('dht-cache save failed:', err?.message || err)
    return 0
  }
}
