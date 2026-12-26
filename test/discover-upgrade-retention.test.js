// Followed Discover creators must survive the upgrade from a pre-unification store folder
// (`trackers/channels-v2/`) to the single canonical `node/` store, including Android's
// reclaimLegacyStorage pass, which copies their media and leaves the folders in place. Follows move only between
// stores of the same account; another or unproven account's folder stays untouched.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createDiscover } from '../src/discover.js'
import { createNode } from '../src/index.js'

const CHAN_A = 'UCSJ4gkVC6NrvII8umztf0Ow'
const CHAN_B = 'UC_x5XG1OV2P6uZZ5FSM9Ttw'
const CHAN_C = 'UCBJycsmduvYEL83R_U4JriQ'
const PASSPHRASE = 'upgrade-retention-passphrase'
// Synthetic account seeds; never real user keys.
const ACCOUNT_1 = '11'.repeat(32)
const ACCOUNT_2 = '22'.repeat(32)

const noFetch = async () => {
  throw new Error('unexpected network fetch')
}

const follow = (discover, channelId, name) =>
  discover.followCreator({
    source: 'youtube',
    channelId,
    name,
    url: `https://www.youtube.com/channel/${channelId}`
  })

const plainDiscover = (storage) => createDiscover({ storage, fetchBytes: noFetch })

const vaultedDiscover = (storage, node) =>
  createDiscover({
    storage,
    fetchBytes: noFetch,
    isVaultConfigured: () => Boolean(node.vaultStatus().configured),
    isVaultLocked: () => Boolean(node.vaultStatus().locked),
    encryptAtRest: node.encryptAtRest,
    decryptAtRest: node.decryptAtRest
  })

const followNames = (storage) =>
  Object.fromEntries(
    plainDiscover(storage)
      .listCreators()
      .creators.map((c) => [c.id, c.name])
  )

function upgradeLayout(t, label) {
  const base = mkdtempSync(join(tmpdir(), `discover-upgrade-${label}-`))
  const openNodes = []
  t.after(async () => {
    for (const n of openNodes.splice(0)) await n.close().catch(() => {})
    rmSync(base, { recursive: true, force: true })
  })
  const open = async (storage, masterSeed = null) => {
    const n = await createNode({
      storage,
      bootstrap: [],
      worklet: true,
      streamServer: false,
      ...(masterSeed ? { masterSeed } : {})
    })
    openNodes.push(n)
    return n
  }
  const closeAll = async () => {
    for (const n of openNodes.splice(0)) await n.close()
  }
  const legacyDir = join(base, 'trackers', 'channels-v2')
  const nodeDir = join(base, 'node')
  return {
    base,
    legacyDir,
    nodeDir,
    open,
    closeAll,
    // Post-#769 boot of the active account (ACCOUNT_1) on node/.
    openActive: () => open(nodeDir, ACCOUNT_1),
    // Pre-#769 install: the app ran in a trackers/ folder and followed creators there. With `account`, the
    // install linked that account before the upgrade; without it, the folder kept its own random identity.
    seedLegacy: async (follows, { dir = legacyDir, account = ACCOUNT_1 } = {}) => {
      const legacy = await open(dir)
      if (account) await legacy.claimWithSeed(account)
      const discover = plainDiscover(dir)
      for (const [id, name] of follows) await follow(discover, id, name)
      await closeAll()
      assert.equal(existsSync(join(dir, 'discover.json')), follows.length > 0)
      assert.equal(existsSync(join(dir, 'corestore')), true)
    }
  }
}

test(
  'upgrade reclaim moves legacy follows into node/, keeps newer node/ follows, and they survive restart',
  { timeout: 120_000 },
  async (t) => {
    const { legacyDir, nodeDir, openActive, closeAll, seedLegacy } = upgradeLayout(t, 'plain')
    await seedLegacy([
      [CHAN_A, 'Legacy A'],
      [CHAN_B, 'Legacy B']
    ])

    // Post-#769 boot on node/; the user follows creators there before Android reclaims the legacy folder.
    const node = await openActive()
    const discover = plainDiscover(nodeDir)
    await follow(discover, CHAN_A, 'Newer A')
    await follow(discover, CHAN_C, 'Newer C')
    const reclaim = await node.reclaimLegacyStorage({
      legacyDirs: [legacyDir],
      importDiscoverFollows: (dir) => discover.importLegacyFollows(dir)
    })
    assert.equal(reclaim.removed, 0, JSON.stringify(reclaim))
    assert.equal(existsSync(legacyDir), true)
    await closeAll()

    assert.deepEqual(followNames(nodeDir), {
      [`youtube:${CHAN_A}`]: 'Newer A',
      [`youtube:${CHAN_B}`]: 'Legacy B',
      [`youtube:${CHAN_C}`]: 'Newer C'
    })
  }
)

test(
  'a creator unfollowed after the import does not come back at the next start',
  { timeout: 120_000 },
  async (t) => {
    const { legacyDir, nodeDir, openActive, closeAll, seedLegacy } = upgradeLayout(t, 'unfollow')
    await seedLegacy([[CHAN_A, 'Legacy A']])
    const start = async (discover) => {
      const node = await openActive()
      await node.reclaimLegacyStorage({
        legacyDirs: [legacyDir],
        importDiscoverFollows: (dir) => discover.importLegacyFollows(dir)
      })
      await closeAll()
    }
    const discover = plainDiscover(nodeDir)
    await start(discover)
    assert.deepEqual(followNames(nodeDir), { [`youtube:${CHAN_A}`]: 'Legacy A' })
    discover.unfollowCreator(`youtube:${CHAN_A}`)
    await start(plainDiscover(nodeDir))
    assert.deepEqual(followNames(nodeDir), {})
  }
)

test(
  'a creator unfollowed after a failed follows marker does not come back at the next start',
  { timeout: 120_000 },
  async (t) => {
    const { legacyDir, nodeDir, openActive, closeAll, seedLegacy } = upgradeLayout(
      t,
      'unfollow-marker'
    )
    await seedLegacy([[CHAN_A, 'Legacy A']])
    const start = async (discover) => {
      const node = await openActive()
      await node.reclaimLegacyStorage({
        legacyDirs: [legacyDir],
        importDiscoverFollows: (dir) => discover.importLegacyFollows(dir)
      })
      await closeAll()
    }
    const discover = plainDiscover(nodeDir)
    // The follows are imported, but the folder refuses the line that records it.
    const real = fs.renameSync
    fs.renameSync = (from, to) => {
      if (String(to).includes('.migrated-to-') && JSON.parse(readFileSync(from, 'utf8')).follows) {
        throw new Error('the marker cannot be written')
      }
      return real(from, to)
    }
    syncBuiltinESMExports()
    try {
      await start(discover)
    } finally {
      fs.renameSync = real
      syncBuiltinESMExports()
    }
    assert.deepEqual(followNames(nodeDir), { [`youtube:${CHAN_A}`]: 'Legacy A' })
    discover.unfollowCreator(`youtube:${CHAN_A}`)
    await start(plainDiscover(nodeDir))
    assert.deepEqual(followNames(nodeDir), {})
  }
)

test(
  'interrupted follow import keeps the legacy folder and a retry finishes the move',
  { timeout: 120_000 },
  async (t) => {
    const { legacyDir, nodeDir, openActive, closeAll, seedLegacy } = upgradeLayout(t, 'retry')
    await seedLegacy([[CHAN_A, 'Legacy A']])

    const node = await openActive()
    const failed = await node.reclaimLegacyStorage({
      legacyDirs: [legacyDir],
      importDiscoverFollows: () => {
        throw new Error('simulated crash during import')
      }
    })
    assert.equal(failed.removed, 0, JSON.stringify(failed))
    assert.equal(failed.kept, 1)
    assert.equal(existsSync(join(legacyDir, 'discover.json')), true)
    await closeAll()

    // Restart; the follows were saved in node/, then the app died before the folder was deleted.
    const node2 = await openActive()
    const discover = plainDiscover(nodeDir)
    assert.equal(discover.importLegacyFollows(legacyDir), true)
    const retried = await node2.reclaimLegacyStorage({
      legacyDirs: [legacyDir],
      importDiscoverFollows: (dir) => discover.importLegacyFollows(dir)
    })
    assert.equal(retried.removed, 0, JSON.stringify(retried))
    await closeAll()

    assert.deepEqual(followNames(nodeDir), { [`youtube:${CHAN_A}`]: 'Legacy A' })
  }
)

test(
  'reclaim keeps a legacy folder with follows when no importer can take them',
  { timeout: 120_000 },
  async (t) => {
    const { legacyDir, openActive, seedLegacy } = upgradeLayout(t, 'noimport')
    await seedLegacy([[CHAN_A, 'Legacy A']])

    const node = await openActive()
    const res = await node.reclaimLegacyStorage({ legacyDirs: [legacyDir] })
    assert.equal(res.removed, 0, JSON.stringify(res))
    assert.equal(existsSync(join(legacyDir, 'discover.json')), true)
  }
)

test(
  'another account in trackers/ keeps its follows and folder while the active account imports its own',
  { timeout: 120_000 },
  async (t) => {
    const { base, legacyDir, nodeDir, openActive, closeAll, seedLegacy } = upgradeLayout(
      t,
      'twoacct'
    )
    const otherDir = join(base, 'trackers', 'default')
    await seedLegacy([[CHAN_A, 'Mine A']])
    await seedLegacy([[CHAN_B, 'Other B']], { dir: otherDir, account: ACCOUNT_2 })
    const otherBytes = readFileSync(join(otherDir, 'discover.json'))

    const node = await openActive()
    const discover = plainDiscover(nodeDir)
    const reclaim = await node.reclaimLegacyStorage({
      legacyDirs: [legacyDir, otherDir],
      importDiscoverFollows: (dir) => discover.importLegacyFollows(dir)
    })
    assert.equal(reclaim.removed, 0, JSON.stringify(reclaim))
    assert.equal(reclaim.kept, 2)
    assert.equal(existsSync(legacyDir), true)
    assert.deepEqual(readFileSync(join(otherDir, 'discover.json')), otherBytes)
    await closeAll()

    assert.deepEqual(followNames(nodeDir), { [`youtube:${CHAN_A}`]: 'Mine A' })
  }
)

test(
  'a legacy folder with its own unlinked identity is never imported or deleted',
  { timeout: 120_000 },
  async (t) => {
    const { legacyDir, nodeDir, openActive, seedLegacy } = upgradeLayout(t, 'unlinked')
    await seedLegacy([[CHAN_A, 'Legacy A']], { account: null })
    const legacyBytes = readFileSync(join(legacyDir, 'discover.json'))

    const node = await openActive()
    const discover = plainDiscover(nodeDir)
    const reclaim = await node.reclaimLegacyStorage({
      legacyDirs: [legacyDir],
      importDiscoverFollows: (dir) => discover.importLegacyFollows(dir)
    })
    assert.equal(reclaim.removed, 0, JSON.stringify(reclaim))
    assert.deepEqual(readFileSync(join(legacyDir, 'discover.json')), legacyBytes)
    assert.deepEqual(followNames(nodeDir), {})
  }
)

test(
  'a legacy folder whose identity file is missing is never imported or deleted',
  { timeout: 120_000 },
  async (t) => {
    const { legacyDir, nodeDir, openActive, seedLegacy } = upgradeLayout(t, 'noident')
    await seedLegacy([[CHAN_A, 'Legacy A']])
    rmSync(join(legacyDir, 'identity.json'))

    const node = await openActive()
    const discover = plainDiscover(nodeDir)
    const reclaim = await node.reclaimLegacyStorage({
      legacyDirs: [legacyDir],
      importDiscoverFollows: (dir) => discover.importLegacyFollows(dir)
    })
    assert.equal(reclaim.removed, 0, JSON.stringify(reclaim))
    assert.equal(existsSync(join(legacyDir, 'discover.json')), true)
    assert.deepEqual(followNames(nodeDir), {})
  }
)

test('legacy folders without follows are never deleted', { timeout: 120_000 }, async (t) => {
  const { base, legacyDir, openActive, seedLegacy } = upgradeLayout(t, 'nofollows')
  const otherDir = join(base, 'trackers', 'default')
  const noIdentityDir = join(base, 'trackers', 'linked')
  await seedLegacy([])
  await seedLegacy([], { dir: otherDir, account: null })
  await seedLegacy([], { dir: noIdentityDir })
  rmSync(join(noIdentityDir, 'identity.json'))

  const node = await openActive()
  const reclaim = await node.reclaimLegacyStorage({
    legacyDirs: [legacyDir, otherDir, noIdentityDir]
  })
  assert.equal(reclaim.removed, 0, JSON.stringify(reclaim))
  assert.equal(reclaim.kept, 3)
  assert.equal(existsSync(join(legacyDir, 'corestore')), true)
  assert.equal(existsSync(join(otherDir, 'corestore')), true)
  assert.equal(existsSync(join(otherDir, 'identity.json')), true)
  assert.equal(existsSync(join(noIdentityDir, 'corestore')), true)
})

test(
  'reclaim keeps a legacy folder holding a quarantined follow file',
  { timeout: 120_000 },
  async (t) => {
    const { legacyDir, nodeDir, openActive, seedLegacy } = upgradeLayout(t, 'quarantine')
    await seedLegacy([[CHAN_A, 'Legacy A']])
    writeFileSync(join(legacyDir, 'discover.json.corrupt-1'), '{"creators":[', { mode: 0o600 })

    const node = await openActive()
    const discover = plainDiscover(nodeDir)
    const res = await node.reclaimLegacyStorage({
      legacyDirs: [legacyDir],
      importDiscoverFollows: (dir) => discover.importLegacyFollows(dir)
    })
    assert.equal(res.removed, 0, JSON.stringify(res))
    assert.equal(existsSync(join(legacyDir, 'discover.json.corrupt-1')), true)
  }
)

test(
  'vaulted discover.enc from another vault is never deleted by upgrade reclaim',
  { timeout: 120_000 },
  async (t) => {
    const { legacyDir, nodeDir, open, openActive, closeAll } = upgradeLayout(t, 'vault')

    // Pre-#769 install with a Recovery Vault: follows live only in encrypted discover.enc.
    const legacy = await open(legacyDir)
    await legacy.setupVault({
      slotKind: 'passphrase',
      slotLabel: 'Test',
      passphrase: PASSPHRASE,
      iterations: 10_000
    })
    await follow(vaultedDiscover(legacyDir, legacy), CHAN_A, 'Legacy A')
    await closeAll()
    assert.equal(existsSync(join(legacyDir, 'discover.enc')), true)
    assert.equal(existsSync(join(legacyDir, 'discover.json')), false)

    // node/ cannot decrypt that file, so the import fails closed and the folder stays.
    const node = await openActive()
    const discover = vaultedDiscover(nodeDir, node)
    const reclaim = await node.reclaimLegacyStorage({
      legacyDirs: [legacyDir],
      importDiscoverFollows: (dir) => discover.importLegacyFollows(dir)
    })
    assert.equal(reclaim.removed, 0, JSON.stringify(reclaim))
    assert.equal(existsSync(join(legacyDir, 'discover.enc')), true)
  }
)

test(
  'legacy plaintext follows stay in the legacy folder while the node/ vault is locked',
  { timeout: 120_000 },
  async (t) => {
    const { legacyDir, nodeDir, openActive, closeAll, seedLegacy } = upgradeLayout(t, 'locked')
    await seedLegacy([[CHAN_A, 'Legacy A']])

    const first = await openActive()
    await first.setupVault({
      slotKind: 'passphrase',
      slotLabel: 'Test',
      passphrase: PASSPHRASE,
      iterations: 10_000
    })
    await closeAll()

    const node = await openActive()
    assert.equal(node.vaultStatus().locked, true)
    const discover = vaultedDiscover(nodeDir, node)
    const reclaim = await node.reclaimLegacyStorage({
      legacyDirs: [legacyDir],
      importDiscoverFollows: (dir) => discover.importLegacyFollows(dir)
    })
    assert.equal(reclaim.removed, 0, JSON.stringify(reclaim))
    assert.equal(existsSync(join(legacyDir, 'discover.json')), true)
    assert.equal(existsSync(join(nodeDir, 'discover.json')), false)
  }
)
