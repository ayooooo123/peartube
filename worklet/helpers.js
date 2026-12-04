import { existsSync } from 'node:fs'
import { join } from 'node:path'

export function noteFor({ node, lanWanted, suspended, lanHost, lanError, seen }) {
  if (!node || !lanWanted) return null
  if (suspended) return 'paused'
  if (!lanHost) return `found no Wi-Fi address; this device has ${seen || 'no IPv4 address'}`
  return lanError ? `failed on ${lanHost}: ${lanError}` : `on ${lanHost}`
}

export function ipv4s(interfaces) {
  return Object.entries(interfaces)
    .flatMap(([name, entries]) =>
      entries
        .filter((e) => (e.family === 'IPv4' || e.family === 4) && !e.internal)
        .map((e) => `${name} ${e.address}`)
    )
    .join(', ')
}

export function withDownload(apiUrl, entry) {
  return apiUrl && apiUrl !== 'http://peartube.ipc' && entry.streamUrl
    ? {
        ...entry,
        downloadUrl: `${apiUrl}/v1/blob${new URL(entry.streamUrl).search}&download=${encodeURIComponent(entry.title)}`
      }
    : entry
}

export function resolveSingleStore(opts, trackersDir, defaultFolder) {
  if (!trackersDir || !defaultFolder || defaultFolder === '.') return opts.storage
  if (existsSync(join(opts.storage, 'corestore'))) return opts.storage
  const primaryDir = join(trackersDir, defaultFolder)
  if (existsSync(join(primaryDir, 'corestore'))) return primaryDir
  return opts.storage
}

export function defaultLegacyDirs(lastTrackersDir, lastDefaultFolder, extra = []) {
  const dirs = [...extra]
  if (lastTrackersDir) {
    if (lastDefaultFolder && lastDefaultFolder !== '.')
      dirs.push(join(lastTrackersDir, lastDefaultFolder))
    dirs.push(
      join(lastTrackersDir, 'default'),
      join(lastTrackersDir, 'channels-v2'),
      join(lastTrackersDir, 'linked')
    )
  }
  return dirs
}

export function createQueue() {
  let turn = Promise.resolve()
  const run = (fn) => {
    const next = turn.then(fn)
    turn = next.catch(() => {})
    return next
  }
  run.idle = () => turn
  return run
}

export function withTimeout(promise, ms, message) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms)
    })
  ]).finally(() => clearTimeout(timer))
}
