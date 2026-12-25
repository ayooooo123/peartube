import b4a from 'b4a'
import sodium from 'sodium-native'
import { mnemonicToMasterSeed, normalizeMnemonic, validateMnemonic } from '../mnemonic.js'
import { HEX64 } from '../protocol.js'

// The master seed of a recovery phrase as 64 hex. The seed buffer is wiped before it returns.
export function seedHexFromMnemonic(phrase) {
  const buf = mnemonicToMasterSeed(phrase)
  try {
    return b4a.toString(buf, 'hex')
  } finally {
    sodium.sodium_memzero(buf)
  }
}

export function parseOptionalSeed({ masterSeed = '', mnemonic = '' } = {}, strict = false) {
  const cleanSeed = String(masterSeed || '')
    .trim()
    .toLowerCase()
  if (cleanSeed) {
    if (HEX64.test(cleanSeed)) return cleanSeed
    if (strict) throw new Error('Master seed must be 64 hex characters')
    return ''
  }
  const cleanPhrase = normalizeMnemonic(mnemonic)
  if (!cleanPhrase) return ''
  if (!validateMnemonic(cleanPhrase)) {
    if (strict) throw new Error('Invalid 12- or 24-word recovery phrase')
    return ''
  }
  return seedHexFromMnemonic(cleanPhrase)
}

export const lockedError = () =>
  Object.assign(new Error('vault_locked'), { code: 'vault_locked', status: 423 })
