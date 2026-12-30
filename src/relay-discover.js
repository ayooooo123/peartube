// The relay's Discover. It outlives the node, which opens later and is reopened by some settings, so the vault rules
// of the follow list come from whichever node is open.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { send as fetchArt } from './art.js'
import { createDiscover } from './discover.js'
import { ubitInfo } from './identify.js'

export function createRelayDiscover({ storage, state, ubitConfigDir, onchange }) {
  // A vault file that the open node does not hold (no node yet, a damaged file, a vault set up behind its back) counts as
  // a locked vault: no follow is shown and none is saved.
  const vaultFile = join(storage, 'vault.enc')
  const vaultStatus = () => {
    const status = state.node?.vaultStatus()
    if (status?.configured) return status
    const present = existsSync(vaultFile)
    return { configured: present, locked: present }
  }
  const discover = createDiscover({
    storage,
    isVaultConfigured: () => vaultStatus().configured,
    isVaultLocked: () => vaultStatus().locked,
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
      const whileOpen = (fn) => () => {
        if (state.node === node) fn()
      }
      node.onVaultUnlock(whileOpen(discover.reloadFromVault))
      node.onVaultSetup(whileOpen(discover.reloadFromVault))
      node.onVaultLock(whileOpen(discover.clearForVaultLock))
      if (vaultStatus().locked) discover.clearForVaultLock()
      else discover.reloadFromVault()
    },
    // Call while `state.node` is still the closing node: the next one may open locked.
    nodeClosing() {
      if (vaultStatus().configured) discover.clearForVaultLock()
    }
  }
}
