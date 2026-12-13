// Followed Discover creators must survive the upgrade from a pre-unification store folder
// (`trackers/channels-v2/`) to the single canonical `node/` store, including Android's
// reclaimLegacyStorage pass that deletes legacy folders after their media moved.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDiscover } from '../src/discover.js'
import { createNode } from '../src/index.js'

const CHAN_A = 'UCSJ4gkVC6NrvII8umztf0Ow'
const CHAN_B = 'UC_x5XG1OV2P6uZZ5FSM9Ttw'
const CHAN_C = 'UCBJycsmduvYEL83R_U4JriQ'
const PASSPHRASE = 'upgrade-retention-passphrase'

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
  const open = async (storage) => {
    const n = await createNode({ storage, bootstrap: [], worklet: true, streamServer: false })
    openNodes.push(n)
    return n
  }
  const closeAll = async () => {
    for (const n of openNodes.splice(0)) await n.close()
  }
  const legacyDir = join(base, 'trackers', 'channels-v2')
  return {
    legacyDir,
    nodeDir: join(base, 'node'),
    open,
    closeAll,
    // Pre-#769 install: the app ran in trackers/channels-v2 and followed creators there.
    seedLegacy: async (follows) => {
      await open(legacyDir)
      const legacy = plainDiscover(legacyDir)
      for (const [id, name] of follows) await follow(legacy, id, name)
      await closeAll()
      assert.equal(existsSync(join(legacyDir, 'discover.json')), true)
      assert.equal(existsSync(join(legacyDir, 'corestore')), true)
    }
  }
}

test(
  'upgrade reclaim moves legacy follows into node/, keeps newer node/ follows, and they survive restart',
  { timeout: 120_000 },
  async (t) => {
    const { legacyDir, nodeDir, open, closeAll, seedLegacy } = upgradeLayout(t, 'plain')
    await seedLegacy([
      [CHAN_A, 'Legacy A'],
      [CHAN_B, 'Legacy B']
    ])

    // Post-#769 boot on node/; the user follows creators there before Android reclaims the legacy folder.
    const node = await open(nodeDir)
    const discover = plainDiscover(nodeDir)
    await follow(discover, CHAN_A, 'Newer A')
    await follow(discover, CHAN_C, 'Newer C')
    const reclaim = await node.reclaimLegacyStorage({
      legacyDirs: [legacyDir],
      importDiscoverFollows: (dir) => discover.importLegacyFollows(dir)
    })
    assert.equal(reclaim.removed, 1, JSON.stringify(reclaim))
    assert.equal(existsSync(legacyDir), false)
    await closeAll()

    assert.deepEqual(followNames(nodeDir), {
      [`youtube:${CHAN_A}`]: 'Newer A',
      [`youtube:${CHAN_B}`]: 'Legacy B',
      [`youtube:${CHAN_C}`]: 'Newer C'
    })
  }
)

test(
  'interrupted follow import keeps the legacy folder and a retry finishes the move',
  { timeout: 120_000 },
  async (t) => {
    const { legacyDir, nodeDir, open, closeAll, seedLegacy } = upgradeLayout(t, 'retry')
    await seedLegacy([[CHAN_A, 'Legacy A']])

    const node = await open(nodeDir)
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
    const node2 = await open(nodeDir)
    const discover = plainDiscover(nodeDir)
    assert.equal(discover.importLegacyFollows(legacyDir), true)
    const retried = await node2.reclaimLegacyStorage({
      legacyDirs: [legacyDir],
      importDiscoverFollows: (dir) => discover.importLegacyFollows(dir)
    })
    assert.equal(retried.removed, 1, JSON.stringify(retried))
    await closeAll()

    assert.deepEqual(followNames(nodeDir), { [`youtube:${CHAN_A}`]: 'Legacy A' })
  }
)

test('reclaim keeps a legacy folder with follows when no importer can take them', async (t) => {
  const { legacyDir, nodeDir, open, seedLegacy } = upgradeLayout(t, 'noimport')
  await seedLegacy([[CHAN_A, 'Legacy A']])

  const node = await open(nodeDir)
  const res = await node.reclaimLegacyStorage({ legacyDirs: [legacyDir] })
  assert.equal(res.removed, 0, JSON.stringify(res))
  assert.equal(existsSync(join(legacyDir, 'discover.json')), true)
})

test('reclaim keeps a legacy folder holding a quarantined follow file', async (t) => {
  const { legacyDir, nodeDir, open, seedLegacy } = upgradeLayout(t, 'quarantine')
  await seedLegacy([[CHAN_A, 'Legacy A']])
  writeFileSync(join(legacyDir, 'discover.json.corrupt-1'), '{"creators":[', { mode: 0o600 })

  const node = await open(nodeDir)
  const discover = plainDiscover(nodeDir)
  const res = await node.reclaimLegacyStorage({
    legacyDirs: [legacyDir],
    importDiscoverFollows: (dir) => discover.importLegacyFollows(dir)
  })
  assert.equal(res.removed, 0, JSON.stringify(res))
  assert.equal(existsSync(join(legacyDir, 'discover.json.corrupt-1')), true)
})

test(
  'vaulted discover.enc from another vault is never deleted by upgrade reclaim',
  { timeout: 120_000 },
  async (t) => {
    const { legacyDir, nodeDir, open, closeAll } = upgradeLayout(t, 'vault')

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
    const node = await open(nodeDir)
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
    const { legacyDir, nodeDir, open, closeAll, seedLegacy } = upgradeLayout(t, 'locked')
    await seedLegacy([[CHAN_A, 'Legacy A']])

    const first = await open(nodeDir)
    await first.setupVault({
      slotKind: 'passphrase',
      slotLabel: 'Test',
      passphrase: PASSPHRASE,
      iterations: 10_000
    })
    await closeAll()

    const node = await open(nodeDir)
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
