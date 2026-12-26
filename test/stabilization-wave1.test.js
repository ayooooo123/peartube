import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import Autobee from 'autobee'
import { createApi } from '../src/http.js'
import { createIdentity } from '../src/node/identity.js'
import { generateMnemonic } from '../src/mnemonic.js'
import { createCastController, receiverKeyPair } from '../src/cast.js'
import { createExternalStore } from '../src/external/store.js'
import { createDiscoverStore } from '../src/discover-store.js'
import { createDiscover } from '../src/discover.js'
import { createAcquirer } from '../src/acquire.js'
import { createSettings } from '../src/settings.js'
import { noteMirrored } from '../src/providers/staging.js'
import { createTombstoneStore } from '../src/node/meta-tombstones.js'
import { createMagnetIndex } from '../src/magnet-index.js'
import { createChromecastController } from '../src/cast-chromecast.js'
import { NS, APP } from '../src/castv2.js'
import { createCatalogCache } from '../src/node/catalog-cache.js'
import { createMigrator } from '../src/node/migrate.js'
import { readLegacyIdentity } from '../src/node/migrate-helpers.js'
import { createNode } from '../src/index.js'
import { StateFileError, readJsonState, writeJsonState } from '../src/state-file.js'

function withTempDir(t, label) {
  const dir = mkdtempSync(join(tmpdir(), `peartube-wave1-${label}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function findQuarantined(dir, filename) {
  return readdirSync(dir).filter((name) => name.startsWith(`${filename}.corrupt-`))
}

function runSubprocessScript(script) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 15_000
  })
}

// ---------------------------------------------------------------------------
// Finding #1 (peartube-js): /v1/cache/clear with bad/oversized/missing body
// ---------------------------------------------------------------------------

test('JS #1: POST /v1/cache/clear rejects malformed, oversized, and unspecified bodies without clearing cache', async (t) => {
  const clearCalls = []
  const api = createApi({
    node: {
      status: () => ({ peers: 0 }),
      clearCache: async (key) => {
        clearCalls.push(key)
        return { cleared: 1, key }
      }
    },
    acquirer: null,
    mirror: null,
    cast: null,
    apiToken: null
  })
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
  t.after(() => api.close())
  const base = `http://127.0.0.1:${api.address().port}`

  // Truncated / malformed JSON must return 400 and never call clearCache(null).
  const badJson = await fetch(`${base}/v1/cache/clear`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"key":"abc'
  })
  assert.equal(badJson.status, 400, 'malformed JSON must return HTTP 400')
  assert.deepEqual(clearCalls, [], 'malformed JSON must not invoke clearCache')

  // Body exceeding MAX_BODY (1 MiB) must return 413 and never call clearCache(null).
  const hugeStatus = await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: api.address().port,
        method: 'POST',
        path: '/v1/cache/clear',
        headers: { 'content-type': 'application/json' }
      },
      (res) => {
        res.resume()
        resolve(res.statusCode)
      }
    )
    req.on('error', (err) => {
      if (err?.code !== 'ECONNRESET' && err?.code !== 'EPIPE') reject(err)
    })
    req.end(JSON.stringify({ key: 'x'.repeat(1024 * 1024 + 64) }))
  })
  assert.equal(hugeStatus, 413, 'oversized body must return HTTP 413')
  assert.deepEqual(clearCalls, [], 'oversized body must not invoke clearCache')

  // Empty object or missing explicit intent must return 400 instead of wiping the whole cache.
  const emptyObj = await fetch(`${base}/v1/cache/clear`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}'
  })
  assert.equal(emptyObj.status, 400, 'empty object without key or all:true must return HTTP 400')
  assert.deepEqual(clearCalls, [], 'empty object must not invoke clearCache')

  // Valid single-key clear succeeds.
  const single = await fetch(`${base}/v1/cache/clear`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'entry-42' })
  })
  assert.equal(single.status, 200)
  assert.deepEqual(clearCalls, ['entry-42'])

  // Explicit { all: true } clears all cache entries.
  const clearAll = await fetch(`${base}/v1/cache/clear`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ all: true })
  })
  assert.equal(clearAll.status, 200)
  assert.deepEqual(clearCalls, ['entry-42', null])
})

// ---------------------------------------------------------------------------
// Finding #2 (peartube-js): Corrupt/unreadable identity.json & receiver.json
// ---------------------------------------------------------------------------

test('JS #2: corrupt identity.json fails loudly, keeps its bytes in place, and never overwrites with a new seed', (t) => {
  const dir = withTempDir(t, 'id-corrupt')
  const idFile = join(dir, 'identity.json')
  const badBytes = '{"masterSeed":"0123456789abcdef'
  writeFileSync(idFile, badBytes, { mode: 0o600 })

  assert.throws(
    () => createIdentity({ storage: dir }),
    (err) => err.code === 'IDENTITY_UNREADABLE' && err.cause?.code === 'STATE_FILE_CORRUPT',
    'corrupt identity.json must throw IDENTITY_UNREADABLE instead of minting a fresh identity'
  )
  assert.equal(readFileSync(idFile, 'utf8'), badBytes, 'corrupt identity.json stays in place')
  assert.deepEqual(findQuarantined(dir, 'identity.json'), [])

  // Repeat read in the same process must still refuse first-run rotation.
  assert.throws(
    () => createIdentity({ storage: dir }),
    (err) => err.code === 'IDENTITY_UNREADABLE',
    'second createIdentity must still fail loudly'
  )
  assert.throws(
    () => writeJsonState(idFile, { masterSeed: 'cc'.repeat(32) }),
    (err) => err instanceof StateFileError && err.code === 'STATE_FILE_BLOCKED',
    'direct write after a failed read must remain blocked'
  )
  assert.equal(
    readFileSync(idFile, 'utf8'),
    badBytes,
    'no replacement identity.json may be written'
  )

  // A fresh process must refuse the same bytes again.
  const fresh = runSubprocessScript(`
    import assert from 'node:assert/strict'
    import { readFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { createIdentity } from './src/node/identity.js'
    import { StateFileError, writeJsonState } from './src/state-file.js'
    const dir = ${JSON.stringify(dir)}
    const idFile = join(dir, 'identity.json')
    assert.throws(
      () => createIdentity({ storage: dir }),
      (err) => err.code === 'IDENTITY_UNREADABLE'
    )
    assert.throws(
      () => writeJsonState(idFile, { masterSeed: 'dd'.repeat(32) }),
      (err) => err instanceof StateFileError && err.code === 'STATE_FILE_BLOCKED'
    )
    assert.equal(readFileSync(idFile, 'utf8'), ${JSON.stringify(badBytes)})
    console.log('FRESH_IDENTITY_BLOCK_OK')
  `)
  assert.equal(
    fresh.status,
    0,
    `fresh identity restart check failed (status=${fresh.status}):\nSTDOUT: ${fresh.stdout}\nSTDERR: ${fresh.stderr}`
  )
  assert.match(fresh.stdout, /FRESH_IDENTITY_BLOCK_OK/)
})

test('JS #2: identity.json validates persisted key fields while allowing empty sentinel and legacy mnemonic', (t) => {
  const badSeedDir = withTempDir(t, 'id-bad-seed')
  const badSeedFile = join(badSeedDir, 'identity.json')
  const badSeedRaw = JSON.stringify({ masterSeed: 'not-64-hex', founded: '' })
  writeFileSync(badSeedFile, badSeedRaw, { mode: 0o600 })
  assert.throws(
    () => createIdentity({ storage: badSeedDir }),
    (err) => err.code === 'IDENTITY_UNREADABLE',
    'invalid nonempty masterSeed must fail validation instead of acting absent'
  )
  assert.equal(readFileSync(badSeedFile, 'utf8'), badSeedRaw)

  const badMnemonicDir = withTempDir(t, 'id-bad-mnemonic')
  const badMnemonicFile = join(badMnemonicDir, 'identity.json')
  writeFileSync(badMnemonicFile, JSON.stringify({ mnemonic: 'totally bogus words' }), {
    mode: 0o600
  })
  assert.throws(
    () => createIdentity({ storage: badMnemonicDir }),
    (err) => err.code === 'IDENTITY_UNREADABLE',
    'invalid nonempty mnemonic must fail validation'
  )

  const sentinelDir = withTempDir(t, 'id-sentinel')
  writeFileSync(
    join(sentinelDir, 'identity.json'),
    JSON.stringify({ masterSeed: '', founded: '', accessKeys: {} }),
    { mode: 0o600 }
  )
  const sentinelId = createIdentity({ storage: sentinelDir })
  assert.equal(sentinelId.idVault, null, 'valid empty sentinel must load without error')

  const legacyDir = withTempDir(t, 'id-legacy-mnemonic')
  const phrase = generateMnemonic(12)
  writeFileSync(join(legacyDir, 'identity.json'), JSON.stringify({ mnemonic: phrase }), {
    mode: 0o600
  })
  const legacyId = createIdentity({ storage: legacyDir })
  assert.ok(legacyId.idVault?.channelKey, 'valid legacy mnemonic must load and derive identity')
})

test('JS #2/#3: concurrent atomic restore during quarantine never deletes the restored live file', (t) => {
  const dir = withTempDir(t, 'state-concurrent-restore')
  const file = join(dir, 'identity.json')
  const tmpRestore = join(dir, 'identity.json.restore-tmp')
  const badPayload = JSON.stringify({ masterSeed: 'invalid-short-seed' })
  const restoredPayload = JSON.stringify({ masterSeed: 'ab'.repeat(32), founded: '' })
  writeFileSync(file, badPayload, { mode: 0o600 })

  // Simulate another writer atomically restoring `file` after readJsonState reads badPayload
  // and right before quarantine runs.
  let caught = null
  assert.throws(
    () =>
      readJsonState(file, {
        now: () => 1700000009999,
        validate: () => {
          writeFileSync(tmpRestore, restoredPayload, { mode: 0o600 })
          renameSync(tmpRestore, file)
          return false
        }
      }),
    (err) => {
      caught = err
      return err instanceof StateFileError && err.code === 'STATE_FILE_CORRUPT'
    }
  )

  assert.equal(existsSync(file), true, 'concurrently restored live file must not be deleted')
  assert.equal(
    readFileSync(file, 'utf8'),
    restoredPayload,
    'concurrently restored live file bytes must stay intact'
  )
  assert.ok(caught.quarantinePath, 'corrupt read bytes must still be backed up')
  assert.equal(
    readFileSync(caught.quarantinePath, 'utf8'),
    badPayload,
    'backup must retain the corrupt bytes rather than the restored bytes'
  )
  // Subsequent read of the live restored file succeeds and clears the block.
  assert.deepEqual(readJsonState(file), JSON.parse(restoredPayload))
})

test('JS #2: unreadable identity.json fails loudly without moving or overwriting the file', (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return
  const dir = withTempDir(t, 'id-unreadable')
  const idFile = join(dir, 'identity.json')
  const original = JSON.stringify({ masterSeed: 'aa'.repeat(32), founded: 'bb'.repeat(32) })
  writeFileSync(idFile, original, { mode: 0o600 })
  chmodSync(idFile, 0o000)
  t.after(() => {
    try {
      chmodSync(idFile, 0o600)
    } catch (err) {
      assert.equal(err?.code, 'ENOENT')
    }
  })

  assert.throws(
    () => createIdentity({ storage: dir }),
    (err) => err.code === 'IDENTITY_UNREADABLE' && err.cause?.code === 'STATE_FILE_UNREADABLE',
    'unreadable identity.json must throw IDENTITY_UNREADABLE'
  )
  chmodSync(idFile, 0o600)
  assert.equal(readFileSync(idFile, 'utf8'), original, 'unreadable identity.json must stay intact')
})

test('JS #2: corrupt receiver.json fails loudly, quarantines bytes, and never regenerates keys over it', (t) => {
  const dir = withTempDir(t, 'recv-corrupt')
  const recvFile = join(dir, 'receiver.json')
  const badBytes = '{"seed":"deadbeef","pairToken":'
  writeFileSync(recvFile, badBytes, { mode: 0o600 })

  assert.throws(
    () => receiverKeyPair(dir),
    (err) => err instanceof StateFileError && err.code === 'STATE_FILE_CORRUPT',
    'corrupt receiver.json must throw STATE_FILE_CORRUPT instead of silently rotating keys'
  )
  assert.equal(existsSync(recvFile), false, 'corrupt receiver.json must be moved aside')
  const quarantined = findQuarantined(dir, 'receiver.json')
  assert.equal(quarantined.length, 1)
  assert.equal(readFileSync(join(dir, quarantined[0]), 'utf8'), badBytes)

  // Repeat call and fresh restart must not rotate receiver keys over a quarantined receiver.json.
  assert.throws(
    () => receiverKeyPair(dir),
    (err) => err instanceof StateFileError && err.code === 'STATE_FILE_CORRUPT'
  )
  const freshRecv = runSubprocessScript(`
    import assert from 'node:assert/strict'
    import { existsSync, readFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { receiverKeyPair } from './src/cast.js'
    import { StateFileError } from './src/state-file.js'
    const dir = ${JSON.stringify(dir)}
    assert.throws(
      () => receiverKeyPair(dir),
      (err) => err instanceof StateFileError && err.code === 'STATE_FILE_CORRUPT'
    )
    assert.equal(existsSync(join(dir, 'receiver.json')), false)
    assert.equal(readFileSync(join(dir, ${JSON.stringify(quarantined[0])}), 'utf8'), ${JSON.stringify(badBytes)})
    console.log('FRESH_RECEIVER_BLOCK_OK')
  `)
  assert.equal(
    freshRecv.status,
    0,
    `fresh receiver restart check failed:\nSTDOUT: ${freshRecv.stdout}\nSTDERR: ${freshRecv.stderr}`
  )
  assert.match(freshRecv.stdout, /FRESH_RECEIVER_BLOCK_OK/)
})

// ---------------------------------------------------------------------------
// Finding #3 (peartube-js): Corrupt JS state files quarantine & refuse overwrite
// ---------------------------------------------------------------------------

test('JS #3: corrupt external-providers.json blocks update() and importFromSync() from overwriting it', (t) => {
  const dir = withTempDir(t, 'ext-corrupt')
  const file = join(dir, 'external-providers.json')
  const corruptBytes = '{"debrid":[{"type":"torbox","apiKey":"keep-my-key"'
  writeFileSync(file, corruptBytes, 'utf8')

  let loadErr = null
  const store = createExternalStore(dir, {
    onError: (err) => {
      loadErr = err
    }
  })
  assert.ok(loadErr, 'corruption must be reported')
  assert.throws(
    () => store.update({ ranking: { maxResolution: '1080p' } }),
    (err) => err instanceof StateFileError && err.code === 'STATE_FILE_BLOCKED',
    'update() must refuse to overwrite corrupt external-providers.json'
  )
  assert.throws(
    () =>
      store.importFromSync({
        ranking: { maxResolution: '1080p' },
        updatedAt: Date.now()
      }),
    (err) => err instanceof StateFileError && err.code === 'STATE_FILE_BLOCKED',
    'importFromSync() must refuse to overwrite corrupt external-providers.json'
  )
  assert.equal(
    readFileSync(file, 'utf8'),
    corruptBytes,
    'original corrupt bytes must remain intact'
  )
})

test('JS #3: corrupt discover.json and unreadable/undecryptable discover.enc never wipe follow lists', async (t) => {
  // 1. Corrupt plaintext discover.json quarantines and refuses blind save.
  const plainDir = withTempDir(t, 'disc-plain')
  const plainFile = join(plainDir, 'discover.json')
  const badPlain = '{"version":1,"creators":[{"id":"youtube:UC1"'
  writeFileSync(plainFile, badPlain, 'utf8')

  const plainStore = createDiscoverStore({ storage: plainDir })
  assert.deepEqual(plainStore.loadInitial(), [])
  const qPlain = findQuarantined(plainDir, 'discover.json')
  assert.equal(qPlain.length, 1, 'corrupt discover.json must be quarantined')
  assert.equal(readFileSync(join(plainDir, qPlain[0]), 'utf8'), badPlain)
  assert.throws(
    () => plainStore.save([]),
    (err) => err instanceof StateFileError && err.code === 'STATE_FILE_BLOCKED',
    'blind save after corrupt discover.json load must be blocked'
  )

  // 2. Vaulted discover.enc whose decrypt fails must NOT overwrite discover.enc or delete discover.json.
  const vaultDir = withTempDir(t, 'disc-vault')
  const encFile = join(vaultDir, 'discover.enc')
  const legacyPlain = join(vaultDir, 'discover.json')
  const encRaw = JSON.stringify({ nonce: 'aa'.repeat(12), ct: 'bb'.repeat(32) })
  const plainRaw = JSON.stringify({
    version: 1,
    creators: [{ source: 'youtube', id: 'youtube:UC123', url: 'https://youtube.com/@x' }]
  })
  writeFileSync(encFile, encRaw, 'utf8')
  writeFileSync(legacyPlain, plainRaw, 'utf8')

  let encryptCalls = 0
  const vaultStore = createDiscoverStore({
    storage: vaultDir,
    isVaultConfigured: () => true,
    isVaultLocked: () => false,
    decryptAtRest: () => null,
    encryptAtRest: (p) => {
      encryptCalls++
      return { nonce: 'cc'.repeat(12), ct: JSON.stringify(p) }
    }
  })
  const loadedVault = vaultStore.loadInitial()
  assert.equal(loadedVault.length, 1, 'readable legacy plaintext creators remain accessible')
  assert.equal(encryptCalls, 0, 'failed decrypt must not overwrite discover.enc')
  assert.equal(existsSync(legacyPlain), true, 'failed decrypt must not delete discover.json')
  assert.equal(readFileSync(encFile, 'utf8'), encRaw, 'discover.enc bytes must stay intact')

  // 3. Locked startup with BOTH discover.json and corrupt/stale discover.enc must NOT unlink discover.json,
  // and follow/unfollow must propagate persistence failures without mutating listCreators().
  const lockedDir = withTempDir(t, 'disc-locked-both')
  const lockedEnc = join(lockedDir, 'discover.enc')
  const lockedPlain = join(lockedDir, 'discover.json')
  writeFileSync(lockedEnc, encRaw, 'utf8')
  writeFileSync(lockedPlain, plainRaw, 'utf8')
  let locked = true
  const discover = createDiscover({
    storage: lockedDir,
    isVaultConfigured: () => true,
    isVaultLocked: () => locked,
    decryptAtRest: () => null,
    encryptAtRest: () => null
  })
  assert.equal(
    existsSync(lockedPlain),
    true,
    'locked startup must never unlink discover.json merely because discover.enc exists'
  )
  assert.equal(readFileSync(lockedPlain, 'utf8'), plainRaw)

  // Unlock with failing decrypt: plaintext stays preserved and follow/unfollow fail loudly without mutating list.
  locked = false
  discover.reloadFromVault()
  assert.equal(discover.listCreators().creators.length, 1)
  assert.equal(existsSync(lockedPlain), true, 'failed unlock decrypt must still keep discover.json')
  await assert.rejects(
    () =>
      discover.followCreator({
        source: 'youtube',
        channelId: 'UC_SHOULD_NOT_SAVE',
        url: 'https://www.youtube.com/channel/UC_SHOULD_NOT_SAVE',
        name: 'Blocked Follow'
      }),
    /persist/i,
    'followCreator must fail when persistence is blocked'
  )
  assert.equal(
    discover.listCreators().creators.length,
    1,
    'blocked followCreator must not mutate in-memory creators'
  )
  assert.throws(
    () => discover.unfollowCreator('youtube:UC123'),
    /persist/i,
    'unfollowCreator must fail when persistence is blocked'
  )
  assert.equal(
    discover.listCreators().creators.length,
    1,
    'blocked unfollowCreator must not mutate in-memory creators'
  )

  // 4. Readable discover.enc + unreadable discover.json (EACCES): subsequent save() and flushBeforeLock()
  // must NEVER unlink discover.json since its follows were never merged.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const eaccesDir = withTempDir(t, 'disc-eacces-plain')
    const eaccesEnc = join(eaccesDir, 'discover.enc')
    const eaccesPlain = join(eaccesDir, 'discover.json')
    const encCreators = [
      { source: 'youtube', id: 'youtube:UC_ENC', url: 'https://www.youtube.com/channel/UC_ENC' }
    ]
    writeFileSync(
      eaccesEnc,
      JSON.stringify({ nonce: 'aa'.repeat(12), ct: JSON.stringify({ creators: encCreators }) }),
      'utf8'
    )
    writeFileSync(eaccesPlain, plainRaw, { mode: 0o600 })
    chmodSync(eaccesPlain, 0o000)
    t.after(() => {
      try {
        chmodSync(eaccesPlain, 0o600)
      } catch (err) {
        assert.equal(err?.code, 'ENOENT')
      }
    })
    const storeEacces = createDiscoverStore({
      storage: eaccesDir,
      isVaultConfigured: () => true,
      isVaultLocked: () => false,
      decryptAtRest: (env) => JSON.parse(env.ct),
      encryptAtRest: (p) => ({ nonce: 'bb'.repeat(12), ct: JSON.stringify(p) })
    })
    const initial = storeEacces.loadInitial()
    assert.equal(initial.length, 1)
    assert.equal(storeEacces.save(initial), true)
    storeEacces.flushBeforeLock(initial)
    chmodSync(eaccesPlain, 0o600)
    assert.equal(
      existsSync(eaccesPlain),
      true,
      'unreadable discover.json must not be unlinked by later save() or flushBeforeLock()'
    )
    assert.equal(readFileSync(eaccesPlain, 'utf8'), plainRaw)
  }
})

test('JS #3: corrupt jobs.json, cast-receivers.json, settings.json, mirrored list, tombstones, and magnet-index quarantine and refuse overwrite', async (t) => {
  // acquire jobs.json
  const acqDir = withTempDir(t, 'acq')
  const jobsFile = join(acqDir, 'jobs.json')
  const badJobs = '[{"id":"j1"'
  writeFileSync(jobsFile, badJobs, 'utf8')
  const acq = createAcquirer({}, jobsFile)
  t.after(() => acq.close())
  const qJobs = findQuarantined(acqDir, 'jobs.json')
  assert.equal(qJobs.length, 1, 'corrupt jobs.json must be quarantined')
  assert.equal(readFileSync(join(acqDir, qJobs[0]), 'utf8'), badJobs)
  assert.throws(
    () => acq.add({ id: 'clip:1', title: 'Test', source: { url: 'https://example.org/a.mp4' } }),
    (err) => err instanceof StateFileError && err.code === 'STATE_FILE_BLOCKED',
    'acquirer must refuse to overwrite after corrupt jobs.json load'
  )
  assert.deepEqual(acq.list(), [], 'failed add() must not leave ghost job in memory')
  let unhandled = null
  const onUnhandled = (err) => {
    unhandled = err
  }
  process.on('unhandledRejection', onUnhandled)
  try {
    acq.kick()
    await new Promise((r) => setTimeout(r, 50))
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
  assert.equal(unhandled, null, 'kick() after blocked add() must not cause an unhandled rejection')

  // Null job record inside valid JSON array must fail validation & quarantine instead of crashing startup.
  const nullJobDir = withTempDir(t, 'acq-null')
  const nullJobsFile = join(nullJobDir, 'jobs.json')
  writeFileSync(nullJobsFile, '[null]', 'utf8')
  let nullAcq = null
  assert.doesNotThrow(() => {
    nullAcq = createAcquirer({}, nullJobsFile)
  }, 'jobs.json containing [null] must fail validation cleanly without uncaught TypeError')
  t.after(() => nullAcq?.close())
  assert.deepEqual(nullAcq.list(), [])
  assert.equal(findQuarantined(nullJobDir, 'jobs.json').length, 1)

  // Relay fallbackJobs must share job-record validation so [null] never throws TypeError.
  let relayHelpers = null
  try {
    relayHelpers = await import('../src/relay-helpers.js')
  } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND') throw err
  }
  assert.ok(relayHelpers, 'src/relay-helpers.js must export createRelayPersistence')
  const fbNullDir = withTempDir(t, 'relay-fb-null')
  writeFileSync(join(fbNullDir, 'jobs.json'), '[null]', 'utf8')
  const fbNull = relayHelpers.createRelayPersistence({
    storage: fbNullDir,
    env: {},
    cfg: () => false,
    getNode: () => null
  })
  assert.deepEqual(
    fbNull.fallbackJobs(),
    [],
    'relay fallbackJobs must reject [null] without throwing TypeError'
  )
  const fbValidDir = withTempDir(t, 'relay-fb-valid')
  writeFileSync(
    join(fbValidDir, 'jobs.json'),
    JSON.stringify([
      { jobId: 'j1', status: 'queued', source: { url: 'https://example.org/a.mp4' } }
    ]),
    'utf8'
  )
  const fbValid = relayHelpers.createRelayPersistence({
    storage: fbValidDir,
    env: {},
    cfg: () => false,
    getNode: () => null
  })
  assert.deepEqual(fbValid.fallbackJobs(), [{ jobId: 'j1', status: 'queued' }])

  // cast-receivers.json
  const castDir = withTempDir(t, 'cast')
  const castFile = join(castDir, 'cast-receivers.json')
  const badCast = '[{"id":"tv-1"'
  writeFileSync(castFile, badCast, 'utf8')
  const castCtrl = createCastController({ storage: castDir, getNode: () => null })
  t.after(() => castCtrl.close())
  const qCast = findQuarantined(castDir, 'cast-receivers.json')
  assert.equal(qCast.length, 1, 'corrupt cast-receivers.json must be quarantined')
  assert.equal(readFileSync(join(castDir, qCast[0]), 'utf8'), badCast)

  // settings.json
  const setDir = withTempDir(t, 'settings')
  const setFile = join(setDir, 'settings.json')
  const badSet = '{"channel":"deadbeef'
  writeFileSync(setFile, badSet, 'utf8')
  assert.throws(
    () => createSettings(setDir),
    (err) => err instanceof StateFileError && err.code === 'STATE_FILE_CORRUPT',
    'corrupt settings.json must fail loudly'
  )
  const qSet = findQuarantined(setDir, 'settings.json')
  assert.equal(qSet.length, 1, 'corrupt settings.json must be quarantined')
  assert.equal(readFileSync(join(setDir, qSet[0]), 'utf8'), badSet)

  // providers/staging.js .peartube-mirrored.json
  const stgDir = withTempDir(t, 'staging')
  const mirroredFile = join(stgDir, '.peartube-mirrored.json')
  const badMirrored = '["01.flac"'
  writeFileSync(mirroredFile, badMirrored, 'utf8')
  assert.throws(
    () => noteMirrored(stgDir, ['02.flac']),
    (err) => err instanceof StateFileError && err.code === 'STATE_FILE_CORRUPT',
    'corrupt .peartube-mirrored.json must quarantine and fail loudly instead of overwriting'
  )
  const qMirrored = findQuarantined(stgDir, '.peartube-mirrored.json')
  assert.equal(qMirrored.length, 1)
  assert.equal(readFileSync(join(stgDir, qMirrored[0]), 'utf8'), badMirrored)
  assert.throws(
    () => noteMirrored(stgDir, ['03.flac']),
    (err) => err instanceof StateFileError && err.code === 'STATE_FILE_CORRUPT',
    'repeat noteMirrored after quarantine must not treat missing file as first run'
  )
  assert.equal(existsSync(mirroredFile), false)

  // meta-tombstones.json
  const tombDir = withTempDir(t, 'tomb')
  const tombFile = join(tombDir, 'meta-tombstones.json')
  const badTomb = '[["aaaa"'
  writeFileSync(tombFile, badTomb, 'utf8')
  const tomb = createTombstoneStore(tombFile)
  const qTomb = findQuarantined(tombDir, 'meta-tombstones.json')
  assert.equal(qTomb.length, 1, 'corrupt meta-tombstones.json must be quarantined')
  assert.equal(readFileSync(join(tombDir, qTomb[0]), 'utf8'), badTomb)
  tomb.applyBatch('a'.repeat(64), { removes: ['card/1'] })
  assert.equal(
    existsSync(tombFile),
    false,
    'blocked tombstone store must not overwrite corrupt file'
  )

  // magnet-index.json
  const magDir = withTempDir(t, 'magnet')
  const magFile = join(magDir, 'magnet-index.json')
  const badMag = '{"version":1,"records":[{'
  writeFileSync(magFile, badMag, 'utf8')
  const fakeSwarm = Object.assign(new EventEmitter(), {
    join: () => ({ flushed: async () => {}, destroy: async () => {} })
  })
  const mag = createMagnetIndex({
    storage: magDir,
    swarm: fakeSwarm,
    peerConnections: new Map(),
    connListeners: new Set(),
    isPrivate: () => true,
    isLan: () => false,
    isSourcePeer: () => false
  })
  t.after(() => mag.close?.())
  const qMag = findQuarantined(magDir, 'magnet-index.json')
  assert.equal(qMag.length, 1, 'corrupt magnet-index.json must be quarantined')
  assert.equal(readFileSync(join(magDir, qMag[0]), 'utf8'), badMag)
})

// ---------------------------------------------------------------------------
// Finding #4 (peartube-js): Sync throws in socket/child-process callbacks
// ---------------------------------------------------------------------------

test('JS #4: malformed Chromecast RECEIVER_STATUS applications does not throw synchronously', async () => {
  class FakeCastClient extends EventEmitter {
    async connect() {}
    send() {}
    close() {}
    async request(_dest, ns, payload) {
      if (ns === NS.RECEIVER && payload.type === 'GET_STATUS') {
        return {
          type: 'RECEIVER_STATUS',
          status: { applications: [{ appId: APP.DASHCAST, transportId: 't-1', sessionId: 's-1' }] }
        }
      }
      if (ns === NS.MEDIA && payload.type === 'LOAD') {
        return { type: 'MEDIA_STATUS', status: [{ mediaSessionId: 1, playerState: 'PLAYING' }] }
      }
      return { type: 'OK' }
    }
  }

  let fakeClient = null
  const ctrl = createChromecastController({
    createClient: () => {
      fakeClient = new FakeCastClient()
      return fakeClient
    }
  })

  await ctrl.play({
    host: '192.0.2.10',
    url: 'http://192.0.2.20:8174/media/test.mp4',
    contentType: 'video/mp4',
    container: 'mp4',
    video: 'h264',
    audio: 'aac',
    skipReceiverNav: true
  })

  assert.doesNotThrow(() => {
    fakeClient.emit('message', {
      namespace: NS.RECEIVER,
      payload: { type: 'RECEIVER_STATUS', status: { applications: {} } }
    })
  }, 'non-array applications object must not throw synchronously')
  assert.equal(
    ctrl.status().active,
    true,
    'malformed non-array applications must not flip active cast to inactive'
  )
  assert.equal(
    ctrl.status().playerState,
    'PLAYING',
    'malformed non-array applications must preserve PLAYING state'
  )

  assert.doesNotThrow(() => {
    fakeClient.emit('message', {
      namespace: NS.RECEIVER,
      payload: { type: 'RECEIVER_STATUS', status: { applications: [null, 42, 'bad'] } }
    })
  }, 'null/primitive entries in applications array must not throw synchronously')
  assert.equal(
    ctrl.status().active,
    true,
    'malformed application array entries must not flip active cast to inactive'
  )

  assert.doesNotThrow(() => {
    fakeClient.emit('message', {
      namespace: NS.RECEIVER,
      payload: { type: 'RECEIVER_STATUS', status: null }
    })
  }, 'null status must not throw synchronously')
  assert.equal(ctrl.status().active, true, 'null status must not flip active cast to inactive')

  assert.doesNotThrow(() => {
    fakeClient.emit('message', {
      namespace: NS.RECEIVER,
      payload: { type: 'RECEIVER_STATUS', status: { applications: [{}] } }
    })
  }, 'application object missing appId must not throw')
  assert.equal(
    ctrl.status().active,
    true,
    'application object missing appId must not flip active cast to inactive'
  )
  assert.equal(
    ctrl.status().playerState,
    'PLAYING',
    'application object missing appId must preserve PLAYING state'
  )

  assert.doesNotThrow(() => {
    fakeClient.emit('message', {
      namespace: NS.RECEIVER,
      payload: { type: 'RECEIVER_STATUS', status: { applications: [{ appId: '' }] } }
    })
  }, 'application object with empty appId must not throw')
  assert.equal(
    ctrl.status().active,
    true,
    'application object with empty appId must not flip active cast to inactive'
  )

  // A valid RECEIVER_STATUS showing DashCast stopped MUST still transition to inactive/IDLE.
  fakeClient.emit('message', {
    namespace: NS.RECEIVER,
    payload: {
      type: 'RECEIVER_STATUS',
      status: { applications: [{ appId: APP.BACKDROP, isIdleScreen: true }] }
    }
  })
  assert.equal(ctrl.status().active, false, 'valid stopped RECEIVER_STATUS must mark cast inactive')
  assert.equal(ctrl.status().playerState, 'IDLE', 'valid stopped RECEIVER_STATUS must set IDLE')

  await ctrl.close()
})

test('JS #4: invalid redirect Location header rejects httpFetch and openUpstreamStream cleanly without uncaught throw', () => {
  const res = runSubprocessScript(`
    import assert from 'node:assert/strict'
    import { createServer } from 'node:http'
    import { httpFetch, openUpstreamStream } from './src/external/http-client.js'
    const srv = createServer((_req, res) => {
      res.writeHead(302, { Location: 'https://[' })
      res.end()
    })
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const url = 'http://127.0.0.1:' + srv.address().port + '/redir'
    try {
      await assert.rejects(() => httpFetch(url, { allowPrivate: true, timeoutMs: 2000 }), /redirect|invalid|url/i)
      await assert.rejects(() => openUpstreamStream(url, { allowPrivate: true, timeoutMs: 2000 }), /redirect|invalid|url/i)
    } finally {
      srv.close()
    }
    console.log('REDIRECT_GUARD_OK')
  `)
  assert.equal(
    res.status,
    0,
    `redirect probe crashed or failed (status=${res.status}):\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`
  )
  assert.match(res.stdout, /REDIRECT_GUARD_OK/)
})

test('JS #4: ubit returning null JSON rejects ubitInfo and downloadPage cleanly without uncaught throw', async (t) => {
  const dir = withTempDir(t, 'ubit-null')
  const stub = join(dir, 'fake-ubit.mjs')
  writeFileSync(stub, `#!/usr/bin/env node\nprocess.stdout.write('null\\n')\n`, { mode: 0o755 })

  const res = runSubprocessScript(`
    import assert from 'node:assert/strict'
    import { ubitInfo, downloadPage } from './src/identify.js'
    const stub = ${JSON.stringify(stub)}
    const dir = ${JSON.stringify(dir)}
    await assert.rejects(() => ubitInfo('https://example.org/watch?v=1', { ubit: stub, timeoutMs: 5000 }), /metadata/i)
    await assert.rejects(() => downloadPage('https://example.org/watch?v=1', dir, { ubit: stub, stallTimeout: 5000 }), /failed|ubit/i)
    console.log('UBIT_NULL_GUARD_OK')
  `)
  assert.equal(
    res.status,
    0,
    `ubit null probe crashed or failed (status=${res.status}):\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`
  )
  assert.match(res.stdout, /UBIT_NULL_GUARD_OK/)
})

// ---------------------------------------------------------------------------
// Finding #5 (peartube-js): Timer callbacks with no error path
// ---------------------------------------------------------------------------

test('JS #5: catalogCache flush() and close() do not throw when plaintext cleanup fails', (t) => {
  const dir = withTempDir(t, 'cat-cache')
  // Create a directory where catalog-cache.json sits so unlinkSync throws EISDIR/EPERM.
  mkdirSync(join(dir, 'catalog-cache.json'))

  const ctx = {
    life: { closing: false },
    identity: {
      isVaultConfigured: () => true,
      isVaultLocked: () => true,
      onVaultLock: () => () => {},
      onVaultUnlock: () => () => {}
    },
    channel: {
      primaryKey: 'a'.repeat(64),
      primaryCache: { entries: [], byId: new Map(), discovered: [] },
      markHasEntries: () => {},
      bumpView: () => {}
    },
    replication: { registerKey: () => {} },
    update: () => {}
  }

  let cache = null
  assert.doesNotThrow(() => {
    cache = createCatalogCache(ctx, {
      storage: dir,
      extraSources: new Map(),
      registerCachedKeys: () => {}
    })
  }, 'createCatalogCache must not throw when plaintext cleanup fails')

  assert.doesNotThrow(() => cache.flush(), 'flush() must not throw on unlink failure')
  assert.doesNotThrow(() => cache.close(), 'close() must not throw on unlink failure')
})

test('JS #5: source rotator catches wakeSource rejections and re-arms timer', async (t) => {
  const dir = withTempDir(t, 'src-rotator')
  const res = runSubprocessScript(`
    import assert from 'node:assert/strict'
    import { join } from 'node:path'
    import Corestore from 'corestore'
    import { createSources } from './src/node/sources.js'
    const dir = ${JSON.stringify(dir)}
    const key1 = 'c'.repeat(64)
    const key2 = 'd'.repeat(64)
    const store = new Corestore(join(dir, 'corestore'))
    await store.ready()
    let wakeCalls = 0
    const origNamespace = store.namespace.bind(store)
    store.namespace = (name) => {
      if (name === 'channel:' + key2) {
        wakeCalls++
        throw new Error('simulated wake failure')
      }
      return origNamespace(name)
    }
    const ctx = {
      opts: { storage: dir, worklet: false, maxActiveSources: 1, sources: [{ key: key1, kind: 'channel' }, { key: key2, kind: 'channel' }] },
      life: { closing: false, suspended: false },
      undo: [],
      identity: {
        isVaultConfigured: () => false,
        isVaultLocked: () => false,
        onVaultLock: () => () => {},
        onVaultUnlock: () => () => {}
      },
      channel: {
        primaryKey: 'a'.repeat(64),
        primaryCache: { entries: [], byId: new Map(), discovered: [] },
        markHasEntries: () => {},
        bumpView: () => {},
        viewEpoch: () => 1
      },
      storage: { store },
      replication: {
        registerKey: () => {},
        scopeStore: (ns) => ns,
        wakeupFor: () => null,
        registerTopic: () => {},
        getWakeupSessions: () => []
      },
      net: {
        swarm: { flush: async () => {} },
        joinOverlayTopic: () => {},
        leaveOverlayTopic: () => {},
        syncDiscovery: () => {}
      },
      update: () => {}
    }
    const sources = await createSources(ctx)
    const deadline = Date.now() + 4500
    while (wakeCalls === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100))
    }
    await new Promise((r) => setTimeout(r, 150))
    assert.ok(wakeCalls >= 1, 'rotator must have attempted wakeSource on key2')
    assert.ok(sources.sourceRotateTimer !== null, 'rotator timer must re-arm after wakeSource failure')
    ctx.life.closing = true
    await sources.close()
    await store.close()
    console.log('ROTATOR_GUARD_OK')
  `)
  assert.equal(
    res.status,
    0,
    `source rotator probe crashed or failed (status=${res.status}):\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`
  )
  assert.match(res.stdout, /ROTATOR_GUARD_OK/)
})

test('JS #5: failed Autobee ready() in wakeSource closes namespace and all child sessions without leaking', async (t) => {
  const dir = withTempDir(t, 'src-partial-open')
  const res = runSubprocessScript(`
    import assert from 'node:assert/strict'
    import { join } from 'node:path'
    import Autobee from 'autobee'
    import Corestore from 'corestore'
    import { createSources } from './src/node/sources.js'
    const dir = ${JSON.stringify(dir)}
    const key1 = 'e'.repeat(64)
    const store = new Corestore(join(dir, 'corestore'))
    await store.ready()

    let openedSessions = 0
    let closedSessions = 0
    function wrapTrack(s) {
      const origSession = s.session.bind(s)
      const origNs = s.namespace.bind(s)
      const origClose = s.close.bind(s)
      let countedClose = false
      s.close = async (...args) => {
        if (!countedClose) {
          countedClose = true
          closedSessions++
        }
        return origClose(...args)
      }
      s.session = (...args) => {
        openedSessions++
        return wrapTrack(origSession(...args))
      }
      s.namespace = (...args) => {
        openedSessions++
        return wrapTrack(origNs(...args))
      }
      return s
    }
    const origStoreNs = store.namespace.bind(store)
    store.namespace = (...args) => {
      openedSessions++
      return wrapTrack(origStoreNs(...args))
    }

    const activeWakeups = new Set()
    const registeredTopics = new Set()
    const origPreBoot = Autobee.prototype._preBoot
    Autobee.prototype._preBoot = async function () {
      throw new Error('simulated Autobee ready failure after constructor sessions')
    }
    try {
      const ctx = {
        opts: { storage: dir, worklet: false, maxActiveSources: 2, sources: [] },
        life: { closing: false, suspended: false },
        undo: [],
        identity: {
          isVaultConfigured: () => false,
          isVaultLocked: () => false,
          onVaultLock: () => () => {},
          onVaultUnlock: () => () => {}
        },
        channel: {
          primaryKey: 'a'.repeat(64),
          primaryCache: { entries: [], byId: new Map(), discovered: [] },
          markHasEntries: () => {},
          bumpView: () => {},
          viewEpoch: () => 1
        },
        storage: { store },
        replication: {
          registerKey: () => {},
          scopeStore: (ns) => ns,
          wakeupFor: (scopeId) => {
            activeWakeups.add(scopeId)
            return { scopeId, addStream: () => {} }
          },
          destroyWakeup: (scopeId) => {
            activeWakeups.delete(scopeId)
          },
          registerTopic: (dk, scopeId) => {
            registeredTopics.add(scopeId)
          },
          unregisterTopic: (dk, scopeId) => {
            registeredTopics.delete(scopeId)
          },
          getWakeupSessions: () => []
        },
        net: {
          swarm: { flush: async () => {} },
          joinOverlayTopic: () => {},
          leaveOverlayTopic: () => {},
          syncDiscovery: () => {}
        },
        update: () => {}
      }
      const sources = await createSources(ctx)
      await assert.rejects(() => sources.addSource({ key: key1, kind: 'channel' }), /simulated Autobee ready failure/)
      assert.ok(openedSessions >= 3, 'Autobee constructor must have opened namespace + child sessions (got ' + openedSessions + ')')
      assert.equal(closedSessions, openedSessions, 'all partial namespace and child sessions must be closed on ready() failure')
      assert.equal(activeWakeups.size, 0, 'failed open must release allocated replication wakeup scope')
      assert.equal(registeredTopics.size, 0, 'failed open must not leave any topic registered')
      ctx.life.closing = true
      await sources.close()
    } finally {
      Autobee.prototype._preBoot = origPreBoot
      await store.close()
    }
    console.log('PARTIAL_OPEN_CLEANUP_OK')
  `)
  assert.equal(
    res.status,
    0,
    `partial-open cleanup probe failed (status=${res.status}):\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`
  )
  assert.match(res.stdout, /PARTIAL_OPEN_CLEANUP_OK/)
})

// ---------------------------------------------------------------------------
// Finding #6 (peartube-js): Migration must not delete ghost sources on failure
// ---------------------------------------------------------------------------

test('JS #6: migrateLocalLibrary does not delete ghost source or write marker when legacy copy fails', async (t) => {
  const legacyDir = withTempDir(t, 'mig-legacy')
  const activeDir = withTempDir(t, 'mig-active')

  // Seed a legacy store with one announced film, then delete its blob core so copy fails/is incomplete.
  const oldNode = await createNode({ storage: legacyDir, bootstrap: [] })
  const oldKey = oldNode.status().channel
  const op = await oldNode.put(
    { id: 'imdb:tt9911001', title: 'Important Legacy Film' },
    Readable.from([randomBytes(64 * 1024)])
  )
  await oldNode.append(op)
  await oldNode.close()

  // Build a real active node that follows oldKey and has source:<oldKey> in account sync.
  const activeNode = await createNode({ storage: activeDir, bootstrap: [] })
  t.after(async () => {
    await activeNode.close().catch(() => {})
  })
  const removedSources = []
  const deletedAccountKeys = []

  // Inject a failing blobs.put into a real createMigrator bound to activeNode's real store/channel.
  const migrator = createMigrator({
    opts: { storage: activeDir, worklet: false },
    life: { closing: false },
    identity: {
      foundedKey: () => '',
      formerFoundedKeys: () => [],
      isVaultLocked: () => false,
      idVault: { channelKey: activeNode.status().channel }
    },
    storage: { store: activeNode.store },
    channel: {
      primaryKey: activeNode.status().channel,
      primaryCache: { entries: [] },
      refreshPrimaryCache: async () => {},
      append: async () => {}
    },
    blobs: {
      adoptOwned: async () => false,
      put: async () => {
        throw new Error('simulated disk full during migration copy')
      }
    },
    net: {
      announceContent: () => {},
      leaveContent: () => {}
    },
    sources: {
      listSources: () => [{ key: oldKey, kind: 'channel' }],
      removeSource: async (k) => {
        removedSources.push(k)
      }
    },
    account: {
      state: async () => ({ raw: { [`source:${oldKey}`]: { key: oldKey } } }),
      del: async (k) => {
        deletedAccountKeys.push(k)
      }
    },
    update: () => {}
  })

  const res = await migrator.migrateLocalLibrary({
    legacyDirs: [legacyDir],
    cleanupGhosts: true
  })

  assert.deepEqual(res.cleanedSources, [], 'failed migration must not clean ghost sources')
  assert.deepEqual(removedSources, [], 'failed migration must not remove followed source')
  assert.deepEqual(
    deletedAccountKeys,
    [],
    'failed migration must not delete synced account source record'
  )
  const marker = join(legacyDir, `.migrated-to-${activeNode.status().channel.slice(0, 16)}`)
  assert.equal(existsSync(marker), false, 'failed migration must not write completion marker')
})

test('JS #6: migration propagates bee.update() failure, founded-key lookup failure, and rechecks unversioned pre-fix markers', async (t) => {
  const activeDir = withTempDir(t, 'mig-active-2')
  const activeNode = await createNode({ storage: activeDir, bootstrap: [] })
  t.after(async () => {
    await activeNode.close().catch(() => {})
  })
  const activeKey = activeNode.status().channel

  // Seed a legacy store with one media entry.
  const legacyDir = withTempDir(t, 'mig-legacy-2')
  const oldNode = await createNode({ storage: legacyDir, bootstrap: [] })
  const oldKey = oldNode.status().channel
  const op = await oldNode.put(
    { id: 'imdb:tt9911002', title: 'Uncopied Legacy Film' },
    Readable.from([randomBytes(32 * 1024)])
  )
  await oldNode.append(op)
  await oldNode.close()

  const buildMigrator = (putFn, activeSeed = '') => {
    const removedSources = []
    const deletedAccountKeys = []
    const migrator = createMigrator({
      opts: { storage: activeDir, worklet: false },
      life: { closing: false },
      identity: {
        foundedKey: () => '',
        formerFoundedKeys: () => [],
        isVaultLocked: () => false,
        idVault: { channelKey: activeKey, masterSeedHex: () => activeSeed }
      },
      storage: { store: activeNode.store },
      channel: {
        primaryKey: activeKey,
        primaryCache: { entries: [] },
        refreshPrimaryCache: async () => {},
        append: async () => {}
      },
      blobs: {
        adoptOwned: async () => false,
        put: putFn
      },
      net: { announceContent: () => {}, leaveContent: () => {} },
      sources: {
        listSources: () => [{ key: oldKey, kind: 'channel' }],
        removeSource: async (k) => {
          removedSources.push(k)
        }
      },
      account: {
        state: async () => ({ raw: { [`source:${oldKey}`]: { key: oldKey } } }),
        del: async (k) => {
          deletedAccountKeys.push(k)
        }
      },
      update: () => {}
    })
    return { migrator, removedSources, deletedAccountKeys }
  }

  // 1. Pre-fix unversioned marker with uncopied media must NOT be trusted to delete legacyDir.
  const marker = join(legacyDir, `.migrated-to-${activeKey.slice(0, 16)}`)
  writeFileSync(
    marker,
    JSON.stringify({ to: activeKey, at: Date.now(), copied: 0, locked: 0, holdsActive: false }),
    { mode: 0o600 }
  )
  const failCopy = buildMigrator(async () => {
    throw new Error('simulated copy failure on rescan')
  })
  const reclaimOldMarker = await failCopy.migrator.reclaimLegacyStorage({
    legacyDirs: [legacyDir]
  })
  assert.equal(reclaimOldMarker.removed, 0, 'unversioned pre-fix marker must not delete legacyDir')
  assert.equal(existsSync(legacyDir), true, 'legacyDir with uncopied media must survive reclaim')
  assert.deepEqual(failCopy.removedSources, [])
  rmSync(marker, { force: true })

  // 1b. A version 2 marker without `unmigrated` (older native builds wrote it after skipping
  // incomplete blobs) must not be trusted either. The folder belongs to the active account here,
  // so a trusted marker would let reclaim delete it.
  const legacySeed = readLegacyIdentity(legacyDir).seed
  assert.ok(legacySeed, 'the legacy folder records its account seed')
  writeFileSync(
    marker,
    JSON.stringify({
      version: 2,
      to: activeKey,
      at: Date.now(),
      copied: 0,
      locked: 0,
      holdsActive: false
    }),
    { mode: 0o600 }
  )
  const failCopyV2 = buildMigrator(async () => {
    throw new Error('simulated copy failure on rescan')
  }, legacySeed)
  const reclaimV2Marker = await failCopyV2.migrator.reclaimLegacyStorage({
    legacyDirs: [legacyDir]
  })
  assert.equal(
    reclaimV2Marker.removed,
    0,
    'a v2 marker without unmigrated must not delete legacyDir'
  )
  assert.equal(existsSync(legacyDir), true, 'legacyDir with uncopied media must survive reclaim')
  assert.deepEqual(failCopyV2.removedSources, [])
  rmSync(marker, { force: true })

  // 1c. A v2 marker written before the folder's corestore was written again (a save that landed in the
  // old store after the copy) must not delete the folder: that entry is not in the active store yet.
  const seedCopy = buildMigrator(async () => op, legacySeed)
  await seedCopy.migrator.migrateLocalLibrary({ legacyDirs: [legacyDir] })
  assert.equal(existsSync(marker), true, 'the completed copy writes the marker')
  const lateNode = await createNode({ storage: legacyDir, bootstrap: [] })
  const lateOp = await lateNode.put(
    { id: 'imdb:tt9911003', title: 'Saved after the copy' },
    Readable.from([randomBytes(32 * 1024)])
  )
  await lateNode.append(lateOp)
  await lateNode.close()
  const failCopyStale = buildMigrator(async () => {
    throw new Error('simulated copy failure on rescan')
  }, legacySeed)
  const reclaimStale = await failCopyStale.migrator.reclaimLegacyStorage({
    legacyDirs: [legacyDir]
  })
  assert.equal(
    reclaimStale.removed,
    0,
    'a marker written before the folder changed must not delete legacyDir'
  )
  assert.equal(
    existsSync(legacyDir),
    true,
    'the entry that landed after the copy must survive reclaim'
  )
  assert.deepEqual(failCopyStale.removedSources, [])
  rmSync(marker, { force: true })

  // 2. bee.update() failure must propagate, preventing marker write and ghost-source deletion.
  const origUpdate = Autobee.prototype.update
  Autobee.prototype.update = async function () {
    throw new Error('simulated bee.update storage failure')
  }
  try {
    const updateFail = buildMigrator(async () => op)
    const resUpdate = await updateFail.migrator.migrateLocalLibrary({
      legacyDirs: [legacyDir],
      cleanupGhosts: true
    })
    assert.ok(resUpdate.failed > 0, 'bee.update() failure must be reported in failed count')
    assert.deepEqual(resUpdate.cleanedSources, [], 'bee.update() failure must not clean sources')
    assert.deepEqual(updateFail.removedSources, [])
    assert.deepEqual(updateFail.deletedAccountKeys, [])
    assert.equal(existsSync(marker), false, 'bee.update() failure must not write marker')
  } finally {
    Autobee.prototype.update = origUpdate
  }

  // 3. Corrupt identity.json (founded-key lookup failure) in legacyDir must prevent completion/deletion.
  const badMetaDir = withTempDir(t, 'mig-bad-founded')
  mkdirSync(join(badMetaDir, 'corestore'), { recursive: true })
  writeFileSync(join(badMetaDir, 'identity.json'), '{"founded":', { mode: 0o600 })
  const metaFail = buildMigrator(async () => op)
  const reclaimBadMeta = await metaFail.migrator.reclaimLegacyStorage({
    legacyDirs: [badMetaDir]
  })
  assert.equal(
    reclaimBadMeta.removed,
    0,
    'founded-key lookup failure must block reclaimLegacyStorage deletion'
  )
  assert.equal(
    existsSync(badMetaDir),
    true,
    'legacy dir with unreadable/corrupt identity must stay'
  )
  const badMetaMarker = join(badMetaDir, `.migrated-to-${activeKey.slice(0, 16)}`)
  assert.equal(existsSync(badMetaMarker), false, 'founded-key failure must not write marker')

  // 4. Valid JSON with malformed non-empty `founded` (63 hex chars) or unusable vault.enc must
  // fail discovery instead of treating as zero candidates and deleting the directory.
  const badFoundedDir = withTempDir(t, 'mig-bad-founded-63')
  mkdirSync(join(badFoundedDir, 'corestore'), { recursive: true })
  writeFileSync(join(badFoundedDir, 'identity.json'), JSON.stringify({ founded: 'a'.repeat(63) }), {
    mode: 0o600
  })
  const badFoundedMig = buildMigrator(async () => op)
  const badFoundedRes = await badFoundedMig.migrator.migrateLocalLibrary({
    legacyDirs: [badFoundedDir],
    cleanupGhosts: true
  })
  assert.ok(badFoundedRes.failed > 0, 'malformed non-empty founded key must record discovery error')
  const reclaimBadFounded = await badFoundedMig.migrator.reclaimLegacyStorage({
    legacyDirs: [badFoundedDir]
  })
  assert.equal(reclaimBadFounded.removed, 0, 'malformed non-empty founded must block deletion')
  assert.equal(existsSync(badFoundedDir), true, 'legacy dir with invalid founded key must survive')
  assert.equal(
    existsSync(join(badFoundedDir, `.migrated-to-${activeKey.slice(0, 16)}`)),
    false,
    'invalid founded key must not write v2 completion marker'
  )

  const badVaultDir = withTempDir(t, 'mig-bad-vault-env')
  mkdirSync(join(badVaultDir, 'corestore'), { recursive: true })
  writeFileSync(join(badVaultDir, 'vault.enc'), JSON.stringify({ v: 99, nonce: 'short', ct: '' }), {
    mode: 0o600
  })
  const badVaultMig = buildMigrator(async () => op)
  const reclaimBadVault = await badVaultMig.migrator.reclaimLegacyStorage({
    legacyDirs: [badVaultDir]
  })
  assert.equal(reclaimBadVault.removed, 0, 'unusable vault.enc envelope must block deletion')
  assert.equal(existsSync(badVaultDir), true, 'legacy dir with unusable vault.enc must survive')
})
