// The passphrase key code, under Node and under Bare (the engine in the apps and the relay image).
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { Hash, pbkdf2Sync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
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

test('Bare leaves no passphrase block or hash state in memory', () => {
  const left = underBare(
    `const { default: sodium } = await import('sodium-native')
     const { pbkdf2Sha256 } = await import('./src/crypto-primitives.js')
     const secrets = new Set()
     const { crypto_hash_sha256_init: init, crypto_hash_sha256_update: update } = sodium
     sodium.crypto_hash_sha256_init = (state) => {
       secrets.add(state)
       init(state)
     }
     sodium.crypto_hash_sha256_update = (state, data) => {
       secrets.add(state)
       if (data.byteLength <= 32 || data.byteLength === 64) secrets.add(data)
       update(state, data)
     }
     pbkdf2Sha256('correct horse', 'ab'.repeat(32), 3)
     return { seen: secrets.size, dirty: [...secrets].filter((buf) => buf.some((byte) => byte)).length }`
  )
  assert.ok(left.seen > 0)
  assert.equal(left.dirty, 0)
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
