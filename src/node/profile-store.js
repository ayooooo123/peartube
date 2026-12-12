// Multi-profile storage registry (<storage>/profiles.json) with zero-touch legacy relay preservation.
// When <storage>/corestore/ already exists without profiles.json, initializes default profile at dir "."
// so existing relay corestores and media blobs are never moved or modified.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import b4a from 'b4a'
import { logger } from '#logger'
import { cleanName } from '../protocol.js'
import { clearStateFileBlock, readJsonState, writeJsonState } from '../state-file.js'

export const PROFILE_STORE_VERSION = 1
export const DEFAULT_PROFILE_GC_DELAY_MS = 30 * 86_400_000
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

function sanitizeProfileId(rawId) {
  if (rawId === undefined || rawId === null || rawId === '') {
    return `p-${b4a.toString(randomBytes(8), 'hex')}`
  }
  const clean = String(rawId).trim().toLowerCase()
  if (!PROFILE_ID_RE.test(clean)) {
    throw new Error('Profile id must match /^[a-z0-9][a-z0-9_-]{0,63}$/')
  }
  return clean
}

function cloneProfile(p) {
  return p ? { ...p } : null
}

function isValidProfileRecord(rec, id) {
  if (rec === null || typeof rec !== 'object') return false
  if (typeof rec.dir !== 'string' || rec.dir.length === 0) return false
  if (rec.dir !== '.' && !rec.dir.startsWith('profiles/')) return false
  if (rec.dir.includes('..')) return false
  return typeof rec.id === 'string' && rec.id === id
}

export function createProfileStore(storageDir) {
  if (typeof storageDir !== 'string' || !storageDir.trim()) {
    throw new Error('Profile store requires a storage directory path')
  }
  const rootDir = resolve(storageDir)
  const registryFile = join(rootDir, 'profiles.json')

  let state = null

  function persist() {
    clearStateFileBlock(registryFile)
    writeJsonState(registryFile, state, { mode: 0o600, spaces: 2 })
  }

  function initDefaultRegistry() {
    const now = Date.now()
    state = {
      version: PROFILE_STORE_VERSION,
      activeId: 'default',
      profiles: {
        default: {
          id: 'default',
          label: 'Default',
          dir: '.',
          createdAt: now,
          gcAt: null
        }
      }
    }
    persist()
  }

  function load() {
    if (existsSync(registryFile)) {
      let parsed = null
      try {
        parsed = readJsonState(registryFile, { onMissing: () => null })
      } catch (err) {
        clearStateFileBlock(registryFile)
        logger.debug('profile-store load failed:', err?.message || err)
        parsed = null
      }
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        parsed.profiles !== null &&
        typeof parsed.profiles === 'object'
      ) {
        const profiles = {}
        for (const [id, rec] of Object.entries(parsed.profiles)) {
          if (!isValidProfileRecord(rec, id)) continue
          profiles[id] = {
            id,
            label: cleanName(rec.label, id === 'default' ? 'Default' : id),
            dir: rec.dir,
            createdAt: Number.isSafeInteger(rec.createdAt) ? rec.createdAt : Date.now(),
            gcAt: Number.isSafeInteger(rec.gcAt) ? rec.gcAt : null
          }
        }
        const ids = Object.keys(profiles)
        if (ids.length > 0) {
          const activeId =
            typeof parsed.activeId === 'string' && profiles[parsed.activeId]
              ? parsed.activeId
              : ids[0]
          state = { version: PROFILE_STORE_VERSION, activeId, profiles }
          return
        }
      }
    }
    // Preserves legacy <storage>/corestore/ in place with dir: '.' when profiles.json is absent.
    initDefaultRegistry()
  }

  load()

  function resolveDirForProfile(profile) {
    return profile.dir === '.' ? rootDir : resolve(rootDir, profile.dir)
  }

  function listProfiles() {
    return Object.values(state.profiles)
      .map(cloneProfile)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  }

  function activeProfile() {
    return cloneProfile(state.profiles[state.activeId] || null)
  }

  function resolveStorageDir(id = null) {
    const targetId = id === null || id === undefined || id === '' ? state.activeId : String(id)
    const profile = state.profiles[targetId]
    if (!profile) throw new Error(`Unknown profile: ${targetId}`)
    return resolveDirForProfile(profile)
  }

  function createProfile({ label = '', id = '' } = {}) {
    const cleanId = sanitizeProfileId(id)
    if (state.profiles[cleanId]) throw new Error(`Profile already exists: ${cleanId}`)
    const cleanLabel = cleanName(label, cleanId)
    const relDir = `profiles/${cleanId}`
    const fullDir = resolve(rootDir, relDir)
    mkdirSync(fullDir, { recursive: true })
    const rec = {
      id: cleanId,
      label: cleanLabel,
      dir: relDir,
      createdAt: Date.now(),
      gcAt: null
    }
    state.profiles[cleanId] = rec
    persist()
    return cloneProfile(rec)
  }

  function switchProfile(id) {
    const targetId = String(id || '').trim()
    const profile = state.profiles[targetId]
    if (!profile) throw new Error(`Unknown profile: ${targetId}`)
    if (profile.gcAt !== null) {
      throw new Error(`Profile is marked for deletion: ${targetId}`)
    }
    state.activeId = targetId
    persist()
    return cloneProfile(profile)
  }

  function markProfileForGc(id, delayMs = DEFAULT_PROFILE_GC_DELAY_MS) {
    const targetId = String(id || '').trim()
    const profile = state.profiles[targetId]
    if (!profile) throw new Error(`Unknown profile: ${targetId}`)
    if (targetId === state.activeId) {
      throw new Error('Switch to another profile before marking active profile for GC')
    }
    const delay = Math.max(0, Math.floor(Number(delayMs) || 0))
    profile.gcAt = Date.now() + delay
    persist()
    return cloneProfile(profile)
  }

  function sweepExpiredProfiles(nowMs = Date.now()) {
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()
    const swept = []
    for (const [id, profile] of Object.entries(state.profiles)) {
      if (profile.gcAt === null || profile.gcAt > now) continue
      if (profile.dir === '.') continue
      if (id === state.activeId) continue
      const fullDir = resolveDirForProfile(profile)
      rmSync(fullDir, { recursive: true, force: true })
      delete state.profiles[id]
      swept.push(id)
    }
    if (swept.length > 0) persist()
    return { swept }
  }

  function selfDestructProfile(id, { allowRoot = false } = {}) {
    const targetId = String(id || '').trim()
    const profile = state.profiles[targetId]
    if (!profile) throw new Error(`Unknown profile: ${targetId}`)
    if (profile.dir === '.' && !allowRoot) {
      throw new Error('Refusing to self-destruct root profile directory without allowRoot: true')
    }
    const fullDir = resolveDirForProfile(profile)
    const isRoot = profile.dir === '.'
    delete state.profiles[targetId]
    if (state.activeId === targetId) {
      const next = Object.values(state.profiles).find((p) => p.gcAt === null)
      state.activeId = next ? next.id : ''
    }
    rmSync(fullDir, { recursive: true, force: true })
    if (!isRoot && existsSync(rootDir)) persist()
    return { destroyed: true, id: targetId, activeId: state.activeId }
  }

  return {
    rootDir,
    registryFile,
    listProfiles,
    activeProfile,
    resolveStorageDir,
    createProfile,
    switchProfile,
    markProfileForGc,
    sweepExpiredProfiles,
    selfDestructProfile
  }
}
