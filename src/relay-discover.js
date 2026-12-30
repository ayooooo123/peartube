// The relay's Discover. It outlives the node, which opens later and is reopened by some settings, so the vault rules
// of the follow list come from whichever node is open.
import { send as fetchArt } from './art.js'
import { createDiscover } from './discover.js'
import { ubitInfo } from './identify.js'
import { createVaultManager } from './vault.js'

export function createRelayDiscover({ storage, state, ubitConfigDir, onchange }) {
  // Without an open node, a configured vault counts as locked: no follow is shown and none is saved.
  let configured = createVaultManager(storage).isConfigured()
  const discover = createDiscover({
    storage,
    isVaultConfigured: () => (state.node ? state.node.vaultStatus().configured : configured),
    isVaultLocked: () => (state.node ? state.node.vaultStatus().locked : configured),
    encryptAtRest: (payload) => state.node?.encryptAtRest(payload) ?? null,
    decryptAtRest: (envelope) => state.node?.decryptAtRest(envelope) ?? null,
    getMirror: () => state.mirror,
    getEntries: () => state.node?.search(null) ?? [],
    onchange,
    ubitInfo: (u, opts) => ubitInfo(u, { configDir: ubitConfigDir, ...opts }),
    fetchBytes: (url, opts = {}) =>
      fetchArt(url, {
        method: opts.method || 'GET',
        body: opts.body ?? null,
        binary: true,
        timeoutMs: opts.timeoutMs || 12_000,
        maxBytes: opts.maxBytes || 4 * 1024 * 1024,
        headers: opts.headers || {}
      })
  })
  return {
    ...discover,
    // Call once `state.node` is the new node.
    nodeOpened(node) {
      node.onVaultUnlock(discover.reloadFromVault)
      node.onVaultSetup(discover.reloadFromVault)
      node.onVaultLock(discover.clearForVaultLock)
      discover.reloadFromVault()
    },
    // Call while `state.node` is still the closing node: the next one may open locked.
    nodeClosing(node) {
      configured = node.vaultStatus().configured
      if (configured) discover.clearForVaultLock()
    }
  }
}
