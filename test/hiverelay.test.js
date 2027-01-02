import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import sodium from 'sodium-native'
import b4a from 'b4a'
import { createNode } from '../src/index.js'
import { createMirrorHost } from '../src/mirror.js'
import { createApi } from '../src/http.js'
import { listenHttp, until } from './helpers/common.mjs'
import { sha256, startMockHiveRelay } from './helpers/p2p.mjs'
import { writeE2eArtifact } from './helpers/relay.mjs'

const tmp = (label) => mkdtempSync(join(tmpdir(), `peartube-hr-${label}-`))

function decodePbFields(buf, start = 0, end = buf.byteLength) {
  const fields = new Map()
  let off = start
  const readVarint = () => {
    let val = 0
    let shift = 0
    while (off < end) {
      const b = buf[off++]
      val += (b & 0x7f) * 2 ** shift
      if ((b & 0x80) === 0) return val
      shift += 7
    }
    throw new Error('Truncated protobuf varint')
  }
  while (off < end) {
    const tag = readVarint()
    const field = tag >>> 3
    const wire = tag & 7
    assert.equal(wire, 2, 'expected length-delimited protobuf wire type')
    const len = readVarint()
    fields.set(field, buf.subarray(off, (off += len)))
  }
  return fields
}

function verifySeedRequestV3(msg) {
  const dkHash = b4a.alloc(32)
  if (msg.discoveryKeys.length > 0) {
    sodium.crypto_generichash(dkHash, b4a.concat(msg.discoveryKeys))
  }
  const meta = b4a.alloc(40)
  const view = new DataView(meta.buffer, meta.byteOffset, 40)
  view.setUint8(0, msg.replicationFactor)
  view.setUint8(1, msg.revocable ? 1 : 0)
  view.setUint8(2, msg.durability || 0)
  view.setBigUint64(8, BigInt(msg.maxStorageBytes), false)
  view.setBigUint64(16, BigInt(msg.ttlSeconds), false)
  view.setUint32(24, msg.bountyRate || 0, false)
  view.setBigUint64(28, BigInt(msg.unseedFreezeMs || 0), false)
  const preimage = b4a.concat([b4a.from('hiverelay.seed-request.v3\0'), msg.appKey, dkHash, meta])
  return sodium.crypto_sign_verify_detached(msg.publisherSignature, preimage, msg.publisherPubkey)
}

async function startFullMockHiveRelay({
  bootstrap,
  apiKey = 'hr-secret',
  acceptMode = 'open',
  allowlist = [],
  region = 'NA',
  availableBytes = 50 * 1024 ** 3
}) {
  let verifiedBeaconManifest = null
  let currentAllowlist = allowlist
  const relay = await startMockHiveRelay({
    storage: tmp('hiverelay-store'),
    bootstrap,
    apiKey,
    region,
    availableBytes,
    withHttp: true,
    onHandshake(hs) {
      assert.equal(hs.major, 1)
    },
    onCoreSized(core, maxStorageBytes) {
      assert.ok(
        core.byteLength <= maxStorageBytes,
        `HiveRelay verified ${core.byteLength} <= ${maxStorageBytes}`
      )
    },
    async onSeedRequest(msg, { store, swarm, seededCores, seedCore, sendAccept, sendDeny }) {
      if (!verifySeedRequestV3(msg)) return sendDeny('bad-signature', 'invalid v3 signature')
      const pubHex = b4a.toString(msg.publisherPubkey, 'hex')
      if (acceptMode === 'review')
        return sendDeny('queued-for-review', 'parked for operator approval')
      if (
        acceptMode === 'allowlist' &&
        !currentAllowlist.map((x) => x.toLowerCase()).includes(pubHex)
      ) {
        return sendDeny('accept-mode:allowlist', 'not on allowlist')
      }
      if (availableBytes < msg.maxStorageBytes) {
        return sendDeny(
          'insufficient-storage',
          `relay has ${availableBytes} bytes available, request asked for ${msg.maxStorageBytes}`
        )
      }
      try {
        const dbCore = store.get({ key: msg.appKey })
        await dbCore.ready()
        swarm.join(dbCore.discoveryKey, { server: true, client: true })
        await until(
          async () => {
            await Promise.allSettled([dbCore.update({ wait: false })])
            return dbCore.length >= 2
          },
          30_000,
          'Hyperdrive beacon db head sync'
        )
        const headerFields = decodePbFields(await dbCore.get(0))
        assert.equal(b4a.toString(headerFields.get(1)), 'hyperbee')
        const metaFields = decodePbFields(headerFields.get(2))
        const contentFeedKey = metaFields.get(1)
        assert.equal(contentFeedKey.byteLength, 32)
        const blobsCore = store.get({ key: contentFeedKey })
        await blobsCore.ready()
        swarm.join(blobsCore.discoveryKey, { server: true, client: true })
        await until(
          async () => {
            await Promise.allSettled([blobsCore.update({ wait: false })])
            return blobsCore.length > 0
          },
          30_000,
          'Hyperdrive beacon blobs head sync'
        )
        const { maxStorageBytes } = msg
        assert.ok(dbCore.byteLength + blobsCore.byteLength <= maxStorageBytes)
        const nodeFields = decodePbFields(await dbCore.get(dbCore.length - 1))
        assert.equal(b4a.toString(nodeFields.get(2)), 'files\0/manifest.json')
        const entryVal = JSON.parse(b4a.toString(nodeFields.get(3)))
        const rawManifest = await blobsCore.get(entryVal.blob.blockOffset)
        verifiedBeaconManifest = JSON.parse(b4a.toString(rawManifest))
        seededCores.set(b4a.toString(msg.appKey, 'hex'), {
          core: dbCore,
          range: dbCore.download({ start: 0, end: -1 }),
          bytesStored: dbCore.byteLength,
          bytesServed: 0
        })
        seededCores.set(b4a.toString(contentFeedKey, 'hex'), {
          core: blobsCore,
          range: blobsCore.download({ start: 0, end: -1 }),
          bytesStored: blobsCore.byteLength,
          bytesServed: 0
        })
        for (const dk of msg.discoveryKeys) {
          const hex = b4a.toString(dk, 'hex')
          if (hex !== b4a.toString(msg.appKey, 'hex')) await seedCore(hex, msg.maxStorageBytes)
        }
        sendAccept(availableBytes)
      } catch (err) {
        sendDeny('storage-admission-blocked', err.message)
      }
    }
  })
  return {
    ...relay,
    get verifiedBeaconManifest() {
      return verifiedBeaconManifest
    },
    setAllowlist: (keys) => {
      currentAllowlist = keys
    }
  }
}

test(
  'existing HiveRelays (HTTP /seed-core and P2P hiverelay-seed DHT) serve PearTube channels and watch magnets after origin goes offline',
  { timeout: 240_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    const cleanups = []
    const activeNodes = new Set()
    const trackNode = (n) => {
      activeNodes.add(n)
      return n
    }
    const closeNode = async (n) => {
      if (!activeNodes.has(n)) return
      activeNodes.delete(n)
      await n.close()
    }
    t.after(async () => {
      await Promise.allSettled([...cleanups].reverse().map((fn) => fn()))
      await Promise.allSettled([...activeNodes].reverse().map((n) => closeNode(n)))
      await testnet.destroy()
    })

    const hrOperator = await startFullMockHiveRelay({
      bootstrap: testnet.bootstrap,
      apiKey: 'blindspark-token',
      region: 'EU'
    })
    cleanups.push(() => hrOperator.close())

    const publisher1 = trackNode(
      await createNode({ storage: tmp('pub1'), bootstrap: testnet.bootstrap })
    )
    const video1Bytes = randomBytes(1300 * 1024 + 37)
    const pub1Entry = await publisher1.publishChannel(
      { id: 'imdb:tt0133093', title: 'The Matrix Supplemental Cut' },
      Readable.from([video1Bytes])
    )
    const pub1Channel = publisher1.status().channel

    const mirror1 = await createMirrorHost({
      node: publisher1,
      storage: tmp('mirror1'),
      acquirer: null,
      rechunk: false,
      hiverelay: `${hrOperator.url}=blindspark-token`,
      pollIntervalMs: 0
    })
    cleanups.push(() => mirror1.close())

    const run1 = await mirror1.run('hiverelay-seed')
    assert.equal(run1.cores, 2, 'pinned both channel core and 512 KiB blobs slot core')
    assert.equal(run1.httpErrors.length, 0, JSON.stringify(run1.httpErrors))
    assert.equal(run1.httpPinned, 2, JSON.stringify(run1))
    await until(
      () => hrOperator.allFullyDownloaded(run1.coreKeys),
      60_000,
      'HiveRelay #1 full block download'
    )

    await mirror1.close()
    await closeNode(publisher1)

    const viewerA = trackNode(
      await createNode({
        storage: tmp('viewer-a'),
        bootstrap: testnet.bootstrap,
        sources: [{ key: pub1Channel, kind: 'channel', alias: 'Matrix Vault' }]
      })
    )

    const hitA = await until(
      async () => (await viewerA.search('imdb:tt0133093'))[0],
      90_000,
      'Viewer A channel sync from HiveRelay #1'
    )
    assert.equal(hitA.sha256, sha256(video1Bytes))
    const rangeRes = await fetch(hitA.streamUrl, { headers: { Range: 'bytes=520000-1060000' } })
    assert.equal(rangeRes.status, 206)
    assert.deepEqual(
      Buffer.from(await rangeRes.arrayBuffer()),
      video1Bytes.subarray(520000, 1060001)
    )
    const fullA = Buffer.from(await (await fetch(hitA.streamUrl)).arrayBuffer())
    assert.equal(sha256(fullA), sha256(video1Bytes))

    await closeNode(viewerA)

    const pureMagnet1 = pub1Entry.magnetUrl.replace(/&source=[0-9a-f]{64}(&kind=[a-z]+)?/i, '')
    const viewerB = trackNode(
      await createNode({ storage: tmp('viewer-b'), bootstrap: testnet.bootstrap })
    )
    const apiB = await listenHttp(createApi({ node: viewerB, acquirer: null }))
    cleanups.push(() => apiB.close())
    const openB = await (
      await fetch(`${apiB.url}/v1/open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ uri: pureMagnet1 })
      })
    ).json()
    assert.equal(openB.action, 'watch')
    const fullB = Buffer.from(await (await fetch(openB.entry.streamUrl)).arrayBuffer())
    assert.equal(
      sha256(fullB),
      sha256(video1Bytes),
      'sourceless magnet viewer streamed exact bytes from HiveRelay #1'
    )
    await closeNode(viewerB)
    await hrOperator.close()

    const hrReview = await startFullMockHiveRelay({
      bootstrap: testnet.bootstrap,
      apiKey: 'locked-1',
      acceptMode: 'review',
      region: 'US'
    })
    cleanups.push(() => hrReview.close())
    const hrAllowlist = await startFullMockHiveRelay({
      bootstrap: testnet.bootstrap,
      apiKey: 'locked-2',
      acceptMode: 'allowlist',
      allowlist: [],
      region: 'AP',
      availableBytes: 40 * 1024 * 1024
    })
    cleanups.push(() => hrAllowlist.close())

    const publisher2 = trackNode(
      await createNode({ storage: tmp('pub2'), bootstrap: testnet.bootstrap })
    )
    const oversizedSlot = publisher2.store.get({ name: 'blobs-1' })
    await oversizedSlot.ready()
    await oversizedSlot.append(Array.from({ length: 96 }, () => randomBytes(512 * 1024)))
    await oversizedSlot.close()

    const video2Bytes = randomBytes(1150 * 1024 + 19)
    const pub2Entry = await publisher2.publishChannel(
      { id: 'imdb:tt0816692', title: 'Interstellar DHT Seeded' },
      Readable.from([video2Bytes])
    )
    const pub2Channel = publisher2.status().channel
    const mirror2 = await createMirrorHost({
      node: publisher2,
      storage: tmp('mirror2'),
      acquirer: null,
      rechunk: false,
      hiverelay: { discover: true, replicas: 2 },
      pollIntervalMs: 0
    })
    cleanups.push(() => mirror2.close())

    const pluginSnapshot = mirror2.list().find((p) => p.name === 'hiverelay-seed')
    assert.match(pluginSnapshot.publisherPubkey, /^[0-9a-f]{64}$/)
    hrAllowlist.setAllowlist([pluginSnapshot.publisherPubkey])

    await until(
      async () => {
        await mirror2.run('hiverelay-seed')
        const st = mirror2.list().find((p) => p.name === 'hiverelay-seed')
        return (
          st.p2pAcceptedRelays.some((r) => r.pubkey === hrAllowlist.pubkey) &&
          st.p2pDeniedRelays.some(
            (r) => r.pubkey === hrReview.pubkey && r.reasonCode === 'queued-for-review'
          ) &&
          st
        )
      },
      90_000,
      'P2P HiveRelay allowlist acceptance + review queue telemetry'
    )

    assert.equal(
      hrAllowlist.verifiedBeaconManifest?.channel,
      pub2Channel,
      'HiveRelay decoded zero-dep Hyperdrive v11/v13 beacon manifest'
    )
    const fittingKeys = [pub2Channel, pub2Entry.blobs]
    await until(
      () => hrAllowlist.allFullyDownloaded(fittingKeys),
      60_000,
      'HiveRelay #2 P2P full block download of fitting cores despite oversized sibling slot'
    )
    assert.equal(
      hrAllowlist.seededCores.has(b4a.toString(oversizedSlot.key, 'hex')),
      false,
      'oversized sibling slot cleanly skipped without poisoning fitting cores'
    )
    const finalPluginInfo = mirror2.list().find((p) => p.name === 'hiverelay-seed')

    await mirror2.close()
    await closeNode(publisher2)

    const viewerC = trackNode(
      await createNode({
        storage: tmp('viewer-c'),
        bootstrap: testnet.bootstrap,
        sources: [{ key: pub2Channel, kind: 'channel', alias: 'Interstellar Feed' }]
      })
    )
    const hitC = await until(
      async () => (await viewerC.search('imdb:tt0816692'))[0],
      90_000,
      'Viewer C sync from P2P-recruited HiveRelay'
    )
    const fullC = Buffer.from(await (await fetch(hitC.streamUrl)).arrayBuffer())
    assert.equal(
      sha256(fullC),
      sha256(video2Bytes),
      'Viewer C streamed exact bytes from P2P-recruited HiveRelay while origin was dead'
    )

    writeE2eArtifact('hiverelay-result.json', {
      test: 'hiverelay supplemental seeder e2e',
      at: new Date().toISOString(),
      httpSeedCore: {
        relayPubkey: hrOperator.pubkey,
        pinnedCores: run1.coreKeys.length,
        offlineRangeVerified: true,
        offlineChannelFullBytes: fullA.byteLength,
        offlineSourcelessMagnetBytes: fullB.byteLength,
        sha256Verified: sha256(fullB) === sha256(video1Bytes)
      },
      p2pDhtSeedProtocol: {
        publisherPubkey: finalPluginInfo.publisherPubkey,
        beaconDriveKey: finalPluginInfo.beaconDriveKey,
        acceptedRelays: finalPluginInfo.p2pAcceptedRelays,
        reviewQueuedRelays: finalPluginInfo.p2pDeniedRelays,
        offlineChannelFullBytes: fullC.byteLength,
        sha256Verified: sha256(fullC) === sha256(video2Bytes)
      }
    })
  }
)
