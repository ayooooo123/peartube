import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import b4a from 'b4a'
import * as mnemonicMod from '../src/mnemonic.js'
const { deriveIdentity, generateMnemonic, sealForPublicKey, unsealWithKeyPair } = mnemonicMod
let cryptoPrimMod = null
try { cryptoPrimMod = await import('../src/crypto-primitives.js') } catch (err) { void err }
const {
  DEFAULT_PBKDF2_ITERATIONS,
  HEX48,
  bufEqual,
  hmacSha256: primHmacSha256,
  pbkdf2Sha256: primPbkdf2Sha256,
  sha256
} = cryptoPrimMod || {}
let vaultMod = null
try { vaultMod = await import('../src/vault.js') } catch (err) { void err }
const {
  createVaultManager,
  decryptVaultPayload,
  derivePrfKek,
  encryptVaultPayload,
  generateVmkHex,
  hmacSha256,
  pbkdf2Sha256,
  readRelayEnvVmk,
  unwrapSlotKey,
  wrapSlotKey
} = vaultMod || {}
const requireVaultModules = () => {
  assert.ok(cryptoPrimMod, 'src/crypto-primitives.js must exist')
  assert.ok(vaultMod, 'src/vault.js must exist')
  assert.equal(typeof sealForPublicKey, 'function', 'sealForPublicKey must be exported')
}
import { createNode } from '../src/index.js'
import { createApi } from '../src/http.js'

const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

test('mnemonic derives deterministic account and sealed-box keys and zeroizes secrets', () => {
  requireVaultModules()
  const a = deriveIdentity(PHRASE)
  const b = deriveIdentity(PHRASE)
  assert.equal(a.channelKey, b.channelKey)
  assert.equal(a.accountKey, b.accountKey)
  assert.notEqual(a.accountKey, a.channelKey)
  assert.equal(a.accountEncryptionKey.byteLength, 32)
  assert.equal(a.accountAuthKey.byteLength, 32)
  assert.ok(b4a.equals(a.accountEncryptionKey, b.accountEncryptionKey))
  assert.ok(b4a.equals(a.accountAuthKey, b.accountAuthKey))
  assert.equal(a.sealPublicKey, b.sealPublicKey)
  assert.equal(a.sealPublicKey.length, 64)

  const sealed = sealForPublicKey('{"pos":42}', a.sealPublicKey)
  const opened = unsealWithKeyPair(sealed, b.sealKeyPair)
  assert.equal(b4a.toString(opened), '{"pos":42}')
  assert.equal(unsealWithKeyPair('deadbeef', b.sealKeyPair), null)

  a.zeroize()
  assert.equal(a.vaultKey, undefined)
  assert.ok(a.epochRootKey.every(x => x === 0))
  assert.ok(a.accountEncryptionKey.every(x => x === 0))
  assert.ok(a.accountAuthKey.every(x => x === 0))
  assert.ok(a.sealKeyPair.secretKey.every(x => x === 0))
  assert.ok(a.ownerKeyPair ? false : true)
})

test('vault primitives: pbkdf2-sha256, prf kek, slot wrap, and payload AEAD', () => {
  requireVaultModules()
  // RFC 6070 test vector: PBKDF2-HMAC-SHA256("password", "salt", 1, 32)
  const dk1 = pbkdf2Sha256('password', b4a.from('salt'), 1, 32)
  assert.equal(b4a.toString(dk1, 'hex'), '120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b')
  const dk2 = pbkdf2Sha256('password', b4a.from('salt'), 2, 32)
  assert.equal(b4a.toString(dk2, 'hex'), 'ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43')

  assert.equal(hmacSha256('key', 'The quick brown fox jumps over the lazy dog').toString('hex'),
    'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8')

  const saltHex = '11'.repeat(32)
  const prfOutHex = '22'.repeat(32)
  const prfKek = derivePrfKek(saltHex, prfOutHex)
  assert.equal(prfKek.byteLength, 32)

  const vmk = b4a.from(generateVmkHex(), 'hex')
  const wrapped = wrapSlotKey(vmk, prfKek)
  assert.equal(wrapped.length, 144)
  assert.ok(b4a.equals(unwrapSlotKey(wrapped, prfKek), vmk))
  assert.equal(unwrapSlotKey(wrapped, b4a.alloc(32, 9)), null)

  const enc = encryptVaultPayload({ mnemonic: PHRASE, accessKeys: { 'a:1': 'bb'.repeat(32) } }, vmk)
  const dec = decryptVaultPayload(enc.nonce, enc.ct, vmk)
  assert.deepEqual(dec, { mnemonic: PHRASE, accessKeys: { 'a:1': 'bb'.repeat(32) } })
  assert.equal(decryptVaultPayload(enc.nonce, enc.ct, b4a.alloc(32, 5)), null)
})

test('vault manager: multiple slots, lock zeroization, write-only sealed queue while locked', () => {
  requireVaultModules()
  const dir = mkdtempSync(join(tmpdir(), 'pt-vault-'))
  try {
    const id = deriveIdentity(PHRASE)
    const vm = createVaultManager(dir)
    assert.equal(vm.isConfigured(), false)
    assert.equal(vm.isLocked(), false)

    const saltHex = 'aa'.repeat(32)
    const prfHex = 'bb'.repeat(32)
    const setupRes = vm.setup({
      payload: { mnemonic: PHRASE, accessKeys: {} },
      metadata: { channelKey: id.channelKey, ownerPublicKey: id.ownerPublicKey, founded: id.channelKey, sealPublicKey: id.sealPublicKey },
      slot: { kind: 'passphrase', label: 'Main Pass', passphrase: 'correct horse battery staple', iterations: 10_000 }
    })
    assert.equal(setupRes.vmkHex.length, 64)
    assert.equal(vm.isConfigured(), true)
    assert.equal(vm.isLocked(), false)

    // Add a WebAuthn Passkey PRF slot without re-encrypting vault ct.
    const pkSlot = vm.addSlot({
      kind: 'passkey',
      label: 'YubiKey 5C',
      credentialId: 'Y3JlZC0x',
      rpId: 'localhost',
      saltHex,
      prfOutputHex: prfHex
    })
    assert.equal(pkSlot.kind, 'passkey')
    assert.equal(vm.status().slots.length, 2)

    // Disk must never contain the plaintext mnemonic.
    const onDisk = readFileSync(vm.vaultFile, 'utf8')
    assert.equal(onDisk.includes('abandon'), false)

    // Lock clears VMK from memory, refuses slot changes, but allows write-only sealed-box queueing.
    vm.lock()
    assert.equal(vm.isLocked(), true)
    assert.throws(() => vm.addSlot({ kind: 'passphrase', passphrase: 'other pass', iterations: 10_000 }), /locked/i)

    const q1 = vm.sealPending({ type: 'watchProgress', id: 'imdb:tt1', posMs: 120_000 })
    const q2 = vm.sealPending({ type: 'watchProgress', id: 'imdb:tt2', posMs: 30_000 })
    assert.equal(q1.pendingCount, 1)
    assert.equal(q2.pendingCount, 2)
    const pendingRaw = readFileSync(vm.pendingFile, 'utf8')
    assert.equal(pendingRaw.includes('imdb:tt1'), false)

    // Wrong passphrase fails; passkey PRF slot unlocks cleanly and drains sealed queue.
    assert.throws(() => vm.unlock({ passphrase: 'wrong pass' }), /Could not unlock/i)
    const unlocked = vm.unlock({ slotId: pkSlot.id, prfOutputHex: prfHex })
    assert.equal(unlocked.mnemonic, PHRASE)
    assert.equal(vm.isLocked(), false)

    const drained = vm.drainSealedPending(id.sealKeyPair)
    assert.equal(drained.length, 2)
    assert.equal(drained[0].record.id, 'imdb:tt1')
    assert.equal(drained[1].record.posMs, 30_000)
    assert.equal(vm.pendingCount(), 0)

    // Removing one slot succeeds; removing the last remaining slot is refused without force.
    vm.removeSlot(pkSlot.id)
    assert.equal(vm.status().slots.length, 1)
    const lastId = vm.status().slots[0].id
    assert.throws(() => vm.removeSlot(lastId), /last unlock slot/i)

    // Relay env / keyfile reader.
    const kf = join(dir, 'vmk.key')
    writeFileSync(kf, setupRes.vmkHex + '\n', { mode: 0o600 })
    assert.equal(readRelayEnvVmk({ PEARTUBE_VAULT_KEY_FILE: kf }), setupRes.vmkHex)
    assert.equal(readRelayEnvVmk({ PEARTUBE_VAULT_KEY: setupRes.vmkHex }), setupRes.vmkHex)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('node vault lifecycle: scrubs identity.json, stays unlocked on suspend/resume, locks on lockVault/close, boots locked, unlocks via HTTP', async () => {
  requireVaultModules()
  const dir = mkdtempSync(join(tmpdir(), 'pt-node-vault-'))
  let node = null
  let srv = null
  try {
    node = await createNode({ storage: dir, mnemonic: PHRASE, bootstrap: [] })
    const initialChannel = node.status().channel
    const setup = node.setupVault({
      passphrase: 'test-vault-passphrase',
      iterations: 10_000,
      slotLabel: 'Test Pass'
    })
    assert.equal(setup.status.configured, true)
    assert.equal(setup.status.locked, false)

    // Plaintext masterSeed and mnemonic must NEVER appear in identity.json on disk once vaulted.
    const idJson = JSON.parse(readFileSync(join(dir, 'identity.json'), 'utf8'))
    assert.equal(idJson.masterSeed, '')
    assert.equal(idJson.mnemonic, undefined)
    assert.equal(idJson.founded, initialChannel)
    // Even while unlocked, identity() must never reveal the 12-word recovery phrase.
    const unlockedIdent = await node.identity({ revealMnemonic: true })
    assert.equal(unlockedIdent.mnemonic, undefined)
    assert.equal(unlockedIdent.mnemonicSet, true)

    // Suspend/resume keeps vault unlocked across brief backgrounding while parking storage/sockets.
    let lockEvents = 0
    node.onVaultLock(() => { lockEvents++ })
    await node.suspend()
    assert.equal(lockEvents, 0)
    assert.equal(node.vaultStatus().locked, false)
    await node.resume()
    assert.equal(lockEvents, 0)
    assert.equal(node.vaultStatus().locked, false)
    const resumedIdent = await node.identity({ revealMnemonic: true })
    assert.equal(resumedIdent.mnemonic, undefined)
    assert.equal(resumedIdent.mnemonicSet, true)
    assert.equal(resumedIdent.vaultLocked, false)

    // Explicit lockVault() locks vault and zeroes keys in RAM.
    node.lockVault()
    assert.equal(lockEvents, 1)
    assert.equal(node.vaultStatus().locked, true)
    const lockedIdent = await node.identity({ revealMnemonic: true })
    assert.equal(lockedIdent.mnemonic, undefined)
    assert.equal(lockedIdent.vaultLocked, true)

    // Queue sealed update while locked.
    node.sealPending({ type: 'history', id: 'imdb:tt999', posMs: 55_000 })
    assert.equal(node.vaultStatus().pendingCount, 1)

    await node.close()
    node = null

    // Reopen without vaultKey: boots locked, preserves public channel key without generating a new channel.
    node = await createNode({ storage: dir, bootstrap: [] })
    assert.equal(node.status().channel, initialChannel)
    assert.equal(node.vaultStatus().configured, true)
    assert.equal(node.vaultStatus().locked, true)

    // Exercise HTTP /v1/vault/* routes.
    srv = createApi({ node, apiToken: 'tok123' })
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${srv.address().port}`
    const auth = { authorization: 'Bearer tok123', 'content-type': 'application/json' }

    const unauth = await fetch(`${base}/v1/vault/status`)
    assert.equal(unauth.status, 401)

    const stRes = await fetch(`${base}/v1/vault/status`, { headers: auth })
    assert.equal(stRes.status, 200)
    assert.equal((await stRes.json()).locked, true)

    const chRes = await fetch(`${base}/v1/vault/passkey/challenge`, { method: 'POST', headers: auth, body: '{}' })
    const ch = await chRes.json()
    assert.equal(ch.challengeHex.length, 64)
    assert.equal(ch.saltHex.length, 64)

    const unlockRes = await fetch(`${base}/v1/vault/unlock`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ passphrase: 'test-vault-passphrase' })
    })
    assert.equal(unlockRes.status, 200)
    const unlocked = await unlockRes.json()
    assert.equal(unlocked.status.locked, false)
    assert.equal(unlocked.pending.length, 1)
    assert.equal(unlocked.pending[0].record.id, 'imdb:tt999')

    const lockRes = await fetch(`${base}/v1/vault/lock`, { method: 'POST', headers: auth, body: '{}' })
    assert.equal((await lockRes.json()).locked, true)

    // node.close() also locks and zeroizes an unlocked vault.
    node.unlockVault({ passphrase: 'test-vault-passphrase' })
    assert.equal(node.vaultStatus().locked, false)
    let closeLockEvents = 0
    node.onVaultLock(() => { closeLockEvents++ })
    await node.close()
    assert.equal(closeLockEvents, 1)
    assert.equal(node.vaultStatus().locked, true)
    node = null
  } finally {
    if (srv) await new Promise(resolve => srv.close(() => resolve()))
    if (node) await node.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('crypto-primitives is pure with zero node:fs or vault.js leaks in pure leaves', () => {
  requireVaultModules()
  assert.equal(DEFAULT_PBKDF2_ITERATIONS, 600_000)
  assert.equal(HEX48.test('ab'.repeat(24)), true)
  assert.equal(HEX48.test('ab'.repeat(23)), false)
  assert.equal(sha256('abc').byteLength, 32)
  assert.equal(b4a.equals(primHmacSha256('k', 'v'), hmacSha256('k', 'v')), true)
  assert.equal(b4a.equals(primPbkdf2Sha256('p', '00'.repeat(16), 2, 32), pbkdf2Sha256('p', '00'.repeat(16), 2, 32)), true)

  const a = b4a.from([1, 2, 3, 4])
  const b = b4a.from([1, 2, 3, 4])
  const c = b4a.from([1, 2, 3, 5])
  assert.equal(bufEqual(a, b), true)
  assert.equal(bufEqual(a.subarray(1, 3), b.subarray(1, 3)), true)
  assert.equal(bufEqual(a, c), false)
  assert.equal(bufEqual(a, b4a.from([1, 2, 3])), false)
  assert.equal(bufEqual(b4a.alloc(0), b4a.alloc(0)), false)
  assert.equal(bufEqual(null, a), false)
  assert.equal(bufEqual(new Uint8Array([1, 2, 3, 4]).buffer, b4a.alloc(4)), false)
  assert.equal(bufEqual(new Uint8Array([1, 2, 3, 4]).buffer, new Uint8Array([1, 2, 3, 4]).buffer), false)
  assert.equal(bufEqual({ byteLength: 4 }, b4a.alloc(4)), false)

  for (const rel of ['src/crypto-primitives.js', 'src/account-apply.js', 'src/pairing.js']) {
    const src = readFileSync(join(process.cwd(), rel), 'utf8')
    assert.equal(/node:fs|from\s+['"]fs['"]/.test(src), false, `${rel} must not import node:fs`)
    assert.equal(/\.\/vault\.js/.test(src), false, `${rel} must not import ./vault.js`)
  }
})

test('two-phase readSealedPending / clearSealedPending preserves unconsumed and concurrently sealed lines', () => {
  requireVaultModules()
  const dir = mkdtempSync(join(tmpdir(), 'pt-vault-2phase-'))
  try {
    const id = deriveIdentity(PHRASE)
    const vm = createVaultManager(dir)
    vm.setup({
      payload: { mnemonic: PHRASE, accessKeys: {} },
      metadata: { channelKey: id.channelKey, ownerPublicKey: id.ownerPublicKey, founded: id.channelKey, sealPublicKey: id.sealPublicKey },
      slot: { kind: 'passphrase', passphrase: 'two-phase-passphrase', iterations: 10_000 }
    })
    vm.lock()

    vm.sealPending({ type: 'put', key: 'shelf:one', value: { peer: 'one' } })
    vm.sealPending({ type: 'put', key: 'shelf:two', value: { peer: 'two' } })
    assert.equal(vm.pendingCount(), 2)

    const items = vm.readSealedPending(id.sealKeyPair)
    assert.equal(items.length, 2)
    assert.equal(vm.pendingCount(), 2, 'readSealedPending must not unlink pendingFile')

    // Concurrently append a 3rd sealed delta before clearing only the 1st line.
    vm.sealPending({ type: 'put', key: 'shelf:three', value: { peer: 'three' } })
    const remainingCount = vm.clearSealedPending([items[0].line])
    assert.equal(remainingCount, 2)
    assert.equal(vm.pendingCount(), 2)

    const rest = vm.readSealedPending(id.sealKeyPair)
    assert.deepEqual(rest.map(x => x.record.key), ['shelf:two', 'shelf:three'])
    assert.equal(vm.clearSealedPending(rest.map(x => x.line)), 0)
    assert.equal(vm.pendingCount(), 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('lockVault zeroizes unlockedVideoKeys, aborts private blob streams, and ends active pairing; narrow DI claim/rotateEpoch work', async () => {
  requireVaultModules()
  const dir = mkdtempSync(join(tmpdir(), 'pt-vault-zero-'))
  let node = null
  try {
    node = await createNode({ storage: dir, mnemonic: PHRASE, bootstrap: [] })
    node.setupVault({ passphrase: 'zero-ram-passphrase', iterations: 10_000 })

    const pub = await node.publish(
      { id: 'imdb:tt1234567', title: 'Private Vault Film', private: true },
      Readable.from([b4a.from('secret-private-media-bytes')])
    )
    const unlockedRes = await fetch(pub.streamUrl)
    assert.equal(unlockedRes.status, 200)
    assert.equal(await unlockedRes.text(), 'secret-private-media-bytes')

    const started = node.pairStart({ deviceName: 'Vault Host' })
    assert.equal(started.active, true)

    node.lockVault()
    assert.equal(node.pairStatus().active, false, 'lockVault cancels active pairing session')
    const lockedRes = await fetch(pub.streamUrl)
    assert.equal(lockedRes.status, 404, 'lockVault clears unlockedVideoKeys so private stream refuses with 404')
    // The web player's note of where the viewer is gets the same answer as a read.
    const hex = pub.blobs
    const { position } = node.blobServer.trimPosition(hex)
    const headers = { range: 'bytes=3-3', 'x-peartube-probe': 'place' }
    assert.equal((await fetch(pub.streamUrl, { method: 'HEAD', headers })).status, 404)
    assert.equal(node.blobServer.trimPosition(hex).position, position, 'a locked film keeps its place')

    node.unlockVault({ passphrase: 'zero-ram-passphrase' })
    const relockedRes = await fetch(pub.streamUrl)
    assert.equal(relockedRes.status, 200, 'unlockVault restores private video playback')
    assert.equal(await relockedRes.text(), 'secret-private-media-bytes')

    const sameClaim = await node.claimWithMnemonic(PHRASE, { alias: 'Self' })
    assert.equal(sameClaim.reopenNeeded, false)
    assert.equal(sameClaim.claimed, true)

    const otherPhrase = generateMnemonic(12)
    const diffClaim = await node.claimWithMnemonic(otherPhrase, { alias: 'Other' })
    assert.equal(diffClaim.reopenNeeded, true)
    assert.equal(diffClaim.claimed, false)

    // Restore original mnemonic and test rotateEpoch narrow DI orchestration.
    await node.claimWithMnemonic(PHRASE, { alias: 'Self' })
    const rot = await node.rotateEpoch()
    assert.equal(rot.epoch, 2)
    assert.ok(rot.accessUri.startsWith(`peartube://access/${node.status().channel}:2:`))
  } finally {
    await node?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
