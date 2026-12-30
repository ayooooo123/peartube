// The passphrase key code, under Node and under Bare (the engine in the apps and the relay image).
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { Hash, pbkdf2Sync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import b4a from 'b4a'
import { pbkdf2Sha256 } from '../src/crypto-primitives.js'
import { createVaultManager } from '../src/vault.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const hex = (text) => Buffer.from(text).toString('hex')

// Runs `body` under Bare with `input` and gives back what it returns.
function underBare(body, input) {
  const script = `(async (input) => { ${body} })(${JSON.stringify(input)})
    .then((result) => console.log(JSON.stringify(result)))`
  const run = spawnSync(join(root, 'node_modules/.bin/bare'), ['-e', script], {
    cwd: root,
    encoding: 'utf8'
  })
  assert.equal(run.status, 0, run.stderr)
  return JSON.parse(run.stdout)
}

const deriveUnderBare = (cases) =>
  underBare(
    `const { pbkdf2Sha256 } = await import('./src/crypto-primitives.js')
     const { default: b4a } = await import('b4a')
     return input.map(([password, salt, ...rest]) => b4a.toString(pbkdf2Sha256(password, salt, ...rest), 'hex'))`,
    cases
  )

test('published PBKDF2-HMAC-SHA256 vectors under Node and Bare', () => {
  const vectors = [
    // RFC 7914, section 11.
    [
      ['passwd', hex('salt'), 1, 64],
      '55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc' +
        '49ca9cccf179b645991664b39d77ef317c71b845b1e30bd509112041d3a19783'
    ],
    [
      ['Password', hex('NaCl'), 80_000, 64],
      '4ddcd8f60b98be21830cee5ef22701f9641a4418d04c0414aeff08876b34ab56' +
        'a1d425a1225833549adb841b51c9b3176a272bdebba1d078478f62b397f33c8d'
    ],
    // The RFC 6070 inputs with SHA-256.
    [
      ['passwordPASSWORDpassword', hex('saltSALTsaltSALTsaltSALTsaltSALTsalt'), 4096, 40],
      '348c89dbcbd32b2f32d814b8116e84cf2b17347ebc1800181c4e2a1fb8dd53e1c635518c7dac47e9'
    ]
  ]
  const cases = vectors.map(([input]) => input)
  const keys = vectors.map(([, key]) => key)
  assert.deepEqual(
    cases.map((input) => pbkdf2Sha256(...input).toString('hex')),
    keys
  )
  assert.deepEqual(deriveUnderBare(cases), keys)
})

test('Bare derives the same keys as OpenSSL for every shape of passphrase, salt, round count and length', () => {
  const passwords = ['', 'a', 'correct horse', 'pässwörd ключ 🔑', 'x'.repeat(63)]
  passwords.push('x'.repeat(64), 'x'.repeat(65), 'é'.repeat(32), 'é'.repeat(33), 'long '.repeat(60))
  const cases = passwords.flatMap((password) =>
    ['', 'ab'.repeat(32), 'cd'.repeat(100)].flatMap((salt) =>
      [
        [1, 32],
        [2, 1],
        [3, 31],
        [7, 33],
        [101, 100]
      ].map((rest) => [password, salt, ...rest])
    )
  )
  assert.deepEqual(
    deriveUnderBare(cases),
    cases.map(([password, salt, rounds, length]) =>
      pbkdf2Sync(password, Buffer.from(salt, 'hex'), rounds, length, 'sha256').toString('hex')
    )
  )
})

test('an extra round does not hash the passphrase blocks again', () => {
  // What a round adds, so the fixed work before the first round does not count.
  const grown = underBare(
    `const { default: sodium } = await import('sodium-native')
     const { pbkdf2Sha256 } = await import('./src/crypto-primitives.js')
     let bytes = 0
     const update = sodium.crypto_hash_sha256_update
     sodium.crypto_hash_sha256_update = (state, data) => {
       bytes += data.byteLength
       update(state, data)
     }
     const hashed = (rounds) => {
       bytes = 0
       pbkdf2Sha256('correct horse', 'ab'.repeat(32), rounds)
       return bytes
     }
     return hashed(1100) - hashed(100)`
  )
  assert.equal(grown / 1000, 64, 'Bare: bytes hashed per round')

  const { update } = Hash.prototype
  let calls = 0
  Hash.prototype.update = function (...args) {
    calls++
    return update.apply(this, args)
  }
  try {
    pbkdf2Sha256('correct horse', 'ab'.repeat(32), 1000)
  } finally {
    Hash.prototype.update = update
  }
  assert.equal(calls, 0, 'Node: rounds hashed from JS')
})

test('Bare wipes every buffer with key material, after a key, an error and a nested call', () => {
  const password = 'correct horse'
  const other = 'other passphrase'
  const salt = 'ab'.repeat(32)
  const otherSalt = 'cd'.repeat(32)
  const got = underBare(
    `const { default: sodium } = await import('sodium-native')
     const { default: b4a } = await import('b4a')
     const { pbkdf2Sha256 } = await import('./src/crypto-primitives.js')
     const { password, other, salt, otherSalt } = input
     const hex = (buf) => b4a.toString(buf, 'hex')
     const owned = b4a.from(password)

     // Every buffer the key code makes. What is not zero at the end was left in memory.
     let made = []
     for (const name of ['alloc', 'from', 'concat']) {
       const make = b4a[name]
       b4a[name] = (...args) => {
         const buf = make(...args)
         made.push(buf)
         return buf
       }
     }
     // Each HMAC ends two hashes, so it is two of these calls.
     const final = sodium.crypto_hash_sha256_final
     let calls = 0
     let at = 0
     let act = null
     sodium.crypto_hash_sha256_final = (state, out) => {
       if (++calls === at) act()
       final(state, out)
     }
     const fail = () => {
       throw new Error('stopped in the middle')
     }
     const run = (work, stopAt = 0, action = null) => {
       made = []
       calls = 0
       at = stopAt
       act = action
       let result
       try {
         result = hex(work())
       } catch (err) {
         result = err.message
       }
       const left = made.filter((buf) => buf.some((byte) => byte)).map(hex)
       return { result, left: [...new Set(left)].sort() }
     }
     const derive = () => pbkdf2Sha256(password, salt, 3, 64)

     // Call 10 is in the second round of the second block: the first 32 bytes are done.
     const inMiddle = 10
     const nested = {}
     return {
       key: run(derive),
       error: run(derive, inMiddle, fail),
       badSalt: run(() => pbkdf2Sha256(password, 'zz', 3, 64)),
       nestedKey: run(derive, inMiddle, () => {
         nested.key = hex(pbkdf2Sha256(other, otherSalt, 3, 64))
       }),
       nestedError: run(derive, inMiddle, () => {
         at = calls + inMiddle
         act = fail
         try {
           pbkdf2Sha256(other, otherSalt, 3, 64)
         } catch (err) {
           nested.error = err.message
         }
       }),
       nested,
       owned: [run(() => pbkdf2Sha256(owned, salt, 3, 64)).result, hex(owned)],
       ownedError: [run(() => pbkdf2Sha256(owned, salt, 3, 64), inMiddle, fail).result, hex(owned)]
     }`,
    { password, other, salt, otherSalt }
  )

  const openssl = (pass, saltHex) =>
    pbkdf2Sync(pass, Buffer.from(saltHex, 'hex'), 3, 64, 'sha256').toString('hex')
  const key = openssl(password, salt)
  const otherKey = openssl(other, otherSalt)
  // The salt is public, and so is the salt with the number of the last block.
  const open = [salt, salt + '00000002']
  const otherOpen = [otherSalt, otherSalt + '00000002']
  const stopped = 'stopped in the middle'
  assert.deepEqual(got.key, { result: key, left: [...open, key].sort() })
  assert.deepEqual(got.error, { result: stopped, left: open })
  assert.deepEqual(got.badSalt.left, [])
  assert.deepEqual(got.nestedKey, {
    result: key,
    left: [...open, key, ...otherOpen, otherKey].sort()
  })
  assert.deepEqual(got.nestedError, { result: key, left: [...open, key, ...otherOpen].sort() })
  assert.deepEqual(got.nested, { key: otherKey, error: stopped })
  assert.deepEqual(got.owned, [key, hex(password)])
  assert.deepEqual(got.ownedError, [stopped, hex(password)])
})

test('Node wipes its copy of the passphrase and leaves the buffer of a caller alone', () => {
  const copies = []
  const { from } = b4a
  b4a.from = (...args) => {
    const buf = from(...args)
    if (args[0] === 'correct horse') copies.push(buf)
    return buf
  }
  const owned = Buffer.from('correct horse')
  try {
    pbkdf2Sha256('correct horse', 'ab'.repeat(32), 3)
    assert.throws(() => pbkdf2Sha256('correct horse', 'ab'.repeat(32), 3, 1.5), RangeError)
    pbkdf2Sha256(owned, 'ab'.repeat(32), 3)
    assert.throws(() => pbkdf2Sha256(owned, 'ab'.repeat(32), 3, 1.5), RangeError)
  } finally {
    b4a.from = from
  }
  assert.deepEqual(
    copies.map((buf) => [buf.byteLength, buf.every((byte) => byte === 0)]),
    [
      [13, true],
      [13, true]
    ]
  )
  assert.equal(owned.toString(), 'correct horse')
})

// Runs under Node and, as text, under Bare. It may only use its arguments.
function roundLimit({ createVaultManager, readFileSync, writeFileSync }, dir, attempt) {
  const passphrase = 'correct horse'
  const max = 2_147_483_647
  const slot = (iterations, id) => ({ kind: 'passphrase', id, passphrase, iterations })
  const setup = (sub, iterations) => {
    const vault = createVaultManager(`${dir}/${sub}`)
    const payload = { mnemonic: 'kept' }
    const result = attempt(() => vault.setup({ payload, slot: slot(iterations, 'good') }))
    return { vault, result: result === undefined ? 'made' : result }
  }
  const refused = setup('refused', max + 1)
  const { vault } = setup('made', 10_000)
  const added = attempt(() => vault.addSlot(slot(max + 1, 'more')))
  const kept = vault.status().slots.map((s) => s.id)
  vault.lock()

  const file = `${dir}/made/vault.enc`
  const envelope = JSON.parse(readFileSync(file, 'utf8'))
  const good = envelope.slots[0]
  const bad = { ...good, id: 'bad', iterations: max + 1 }
  const unlock = (slots, creds) => {
    writeFileSync(file, JSON.stringify({ ...envelope, slots }))
    const opened = createVaultManager(`${dir}/made`)
    return attempt(() => opened.unlock(creds).mnemonic)
  }
  return {
    setup: refused.result,
    setupSaved: refused.vault.isConfigured(),
    added,
    kept,
    fallback: unlock([bad, good], { passphrase }),
    alone: unlock([bad], { passphrase }),
    wrongAndUnsupported: unlock([bad, good], { passphrase: 'wrong horse' }),
    wrong: unlock([good], { passphrase: 'wrong horse' }),
    wrongKey: unlock([bad], { vmkHex: 'ab'.repeat(32) })
  }
}

const roundLimitWanted = (() => {
  const rule = 'more than 2147483647 passphrase rounds, which PearTube does not support'
  const wrong = 'Could not unlock vault with the provided credentials'
  return {
    setup: `Cannot create a vault slot with ${rule}`,
    setupSaved: false,
    added: `Cannot create a vault slot with ${rule}`,
    kept: ['good'],
    fallback: 'kept',
    alone: `Could not open every vault slot: one has ${rule}`,
    wrongAndUnsupported: `Could not open every vault slot: one has ${rule}`,
    wrong,
    wrongKey: wrong
  }
})()

test('Node refuses a slot with too many rounds and unlocks with the next one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-rounds-'))
  // Key code that hashes from JS would start the rounds, so the hash stops any attempt after 100,000 calls.
  const { update } = Hash.prototype
  let calls = 0
  Hash.prototype.update = function (...args) {
    if (++calls > 100_000) throw new Error('started the rounds')
    return update.apply(this, args)
  }
  try {
    const attempt = (work) => {
      calls = 0
      try {
        return work()
      } catch (err) {
        return err.message
      }
    }
    const fs = { readFileSync, writeFileSync }
    assert.deepEqual(roundLimit({ createVaultManager, ...fs }, dir, attempt), roundLimitWanted)
  } finally {
    Hash.prototype.update = update
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Bare refuses a slot with too many rounds and unlocks with the next one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-rounds-'))
  try {
    // Without a limit Bare would start the rounds, so the hash stops any attempt after 100,000 calls.
    const got = underBare(
      `const { default: sodium } = await import('sodium-native')
       const { readFileSync, writeFileSync } = await import('bare-fs')
       const { createVaultManager } = await import('./src/vault.js')
       const update = sodium.crypto_hash_sha256_update
       let calls = 0
       sodium.crypto_hash_sha256_update = (state, data) => {
         if (++calls > 100000) throw new Error('started the rounds')
         update(state, data)
       }
       const attempt = (work) => {
         calls = 0
         try {
           return work()
         } catch (err) {
           return err.message
         }
       }
       const run = ${roundLimit}
       return run({ createVaultManager, readFileSync, writeFileSync }, input.dir, attempt)`,
      { dir }
    )
    assert.deepEqual(got, roundLimitWanted)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a vault made by the old key code opens under Node and Bare, and a wrong passphrase does not', () => {
  const passphrase = 'pässwörd ключ 🔑'
  const wrong = 'pässwörd ключ'
  const mnemonic = 'made before the fast key code'
  const dir = mkdtempSync(join(tmpdir(), 'pt-pbkdf2-'))
  try {
    writeFileSync(
      join(dir, 'vault.enc'),
      JSON.stringify({
        v: 1,
        alg: 'xsalsa20-poly1305',
        nonce: '7569d12d7ce699b3df3245bab9af07edf71f6eee6665dae0',
        ct: 'b7b210b4af0083e1715397747e31d27ee0617abcadd5af5da3806dd612e1807421f13fba7c5bcbf3ba37d6252d73d1779db98b3b3f8e3e245fcef5c0',
        slots: [
          {
            id: 'old',
            kind: 'passphrase',
            kdf: 'pbkdf2-sha256',
            salt: '2b5e593f514b38454bddb0789e82222a52f9d7276280c7b2922fe3a8d3e7184b',
            iterations: 10_001,
            wrappedVmk:
              '34b2387b58a5e63194dcbb526f99d921eece359c09a2f55b59086b3da2cd37c687cf95dfc603d279477dbe4bdd2dfa1aafbf05abf0e123f38742ef084bf49eb3fc211bd1b4e81f95'
          }
        ]
      })
    )
    const vault = createVaultManager(dir)
    assert.throws(() => vault.unlock({ passphrase: wrong }), /Could not unlock/)
    assert.equal(vault.unlock({ passphrase }).mnemonic, mnemonic)
    vault.lock()

    const bare = underBare(
      `const { createVaultManager } = await import('./src/vault.js')
       const vault = createVaultManager(input.dir)
       let refused = ''
       try {
         vault.unlock({ passphrase: input.wrong })
       } catch (err) {
         refused = err.message
       }
       const { mnemonic } = vault.unlock({ passphrase: input.passphrase })
       vault.lock()
       return { refused, mnemonic }`,
      { dir, passphrase, wrong }
    )
    assert.match(bare.refused, /Could not unlock/)
    assert.equal(bare.mnemonic, mnemonic)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
