import b4a from 'b4a'

export const STRICT_SCOPES = new Set(['search', 'magnet-index'])
export const isMetaScope = (scopeId) => scopeId.startsWith('meta:')
export const isAccountScope = (scopeId) => scopeId.startsWith('account:')
export const isStrictScope = (scopeId) =>
  STRICT_SCOPES.has(scopeId) || isMetaScope(scopeId) || isAccountScope(scopeId)
export const hasNonStrictScope = (state) => [...state.scopes].some((s) => !isStrictScope(s))
export const toHex = (buf) =>
  typeof buf === 'string' ? buf.toLowerCase() : b4a.toString(buf, 'hex')

export function addMapSet(map, key, val) {
  let set = map.get(key)
  if (!set) {
    set = new Set()
    map.set(key, set)
  }
  set.add(val)
}

export function delMapSet(map, key, val) {
  const set = map.get(key)
  if (!set) return
  set.delete(val)
  if (set.size === 0) map.delete(key)
}

export function createScopeStore(storeSession, scopeId, registerCore) {
  return {
    get ns() {
      return storeSession.ns
    },
    get storage() {
      return storeSession.storage
    },
    get primaryKey() {
      return storeSession.primaryKey
    },
    get readOnly() {
      return storeSession.readOnly
    },
    get manifestVersion() {
      return storeSession.manifestVersion
    },
    ready: () => storeSession.ready(),
    close: () => storeSession.close(),
    findingPeers: () => storeSession.findingPeers(),
    createKeyPair: (name, ns) => storeSession.createKeyPair(name, ns),
    getAuth: (dk) => storeSession.getAuth(dk),
    list: (ns) => storeSession.list(ns),
    purge: (keys, opts) => storeSession.purge(keys, opts),
    watch: (fn) => storeSession.watch(fn),
    unwatch: (fn) => storeSession.unwatch(fn),
    notifyGroup: (topic) => storeSession.notifyGroup(topic),
    session: (opts) => createScopeStore(storeSession.session(opts), scopeId, registerCore),
    namespace: (name, opts) =>
      createScopeStore(storeSession.namespace(name, opts), scopeId, registerCore),
    get: (opts) => registerCore(storeSession.get(opts), scopeId)
  }
}

export function renameScopeState(maps, oldId, newId) {
  if (!oldId || !newId || oldId === newId) return
  const { scopeAliases, topicScopes, scopeCores, coreScopes, scopeWakeups, conns } = maps
  scopeAliases.set(oldId, newId)
  for (const set of topicScopes.values()) {
    if (set.delete(oldId)) set.add(newId)
  }
  const oldCores = scopeCores.get(oldId)
  if (oldCores) {
    scopeCores.delete(oldId)
    let dest = scopeCores.get(newId)
    if (!dest) {
      dest = new Map()
      scopeCores.set(newId, dest)
    }
    for (const [dHex, sessions] of oldCores) {
      let ds = dest.get(dHex)
      if (!ds) {
        ds = new Set()
        dest.set(dHex, ds)
      }
      for (const c of sessions) ds.add(c)
    }
  }
  for (const set of coreScopes.values()) {
    if (set.delete(oldId)) set.add(newId)
  }
  const w = scopeWakeups.get(oldId)
  if (w) {
    scopeWakeups.delete(oldId)
    scopeWakeups.set(newId, w)
  }
  for (const state of conns.values()) {
    if (state.scopes.delete(oldId)) state.scopes.add(newId)
    if (state.wakeupScopes.delete(oldId)) state.wakeupScopes.add(newId)
  }
}
