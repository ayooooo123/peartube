import b4a from 'b4a'
import sodium from 'sodium-native'
import { normalizeMnemonic, sealForPublicKey, unsealWithKeyPair } from '../mnemonic.js'
import { lockedError, parseOptionalSeed } from './seed.js'

const noWordsError = () =>
  Object.assign(new Error('This device holds no recovery words for this account'), {
    code: 'no_recovery_words',
    status: 404
  })

const wrongWordsError = () =>
  Object.assign(new Error('These recovery words are not for this account'), {
    code: 'wrong_recovery_words',
    status: 400
  })

// `{ channelKey, sealedWords }`: the 12 words of the account this device made, sealed to that account's own key.
// Its seed opens them, so a vault protects them too. A confirmed backup leaves `sealedWords` empty. A record of
// another account, or in a shape this engine cannot read, is written back as found.
// `account()` is the open account now: { idVault, seedHex, channelKey, locked }, `channelKey` also while locked.
export function createRecoveryWords(saved, { account, save, onUpdate }) {
  let recovery = saved

  function open(sealedWords) {
    const opened = unsealWithKeyPair(sealedWords, account().idVault.sealKeyPair)
    if (!opened) return ''
    const words = b4a.toString(opened)
    sodium.sodium_memzero(opened)
    return words
  }

  // The save that follows can erase the only other copy, so the sealed one has to open first.
  function keep(words) {
    const { channelKey, sealPublicKey } = account().idVault
    const sealedWords = sealForPublicKey(words, sealPublicKey)
    if (open(sealedWords) !== words) throw new Error('The sealed recovery words do not open')
    recovery = { channelKey, sealedWords }
  }

  // Older engines saved the plain words. The next save drops them, so the only copy is sealed first.
  function sealLegacy(record) {
    const words = normalizeMnemonic(record.mnemonic)
    const { idVault, seedHex } = account()
    if (words && idVault && parseOptionalSeed({ mnemonic: words }, false) === seedHex) keep(words)
  }

  // The backup record of the open account, also while its vault is locked.
  function own() {
    const { channelKey } = account()
    const mine = Boolean(channelKey) && recovery?.channelKey === channelKey
    return mine && typeof recovery.sealedWords === 'string' ? recovery : null
  }

  // 'needed': the words are here and nobody confirmed a backup. 'confirmed': someone gave this device the right words.
  // 'unknown': it holds no words and cannot tell, as for an account made before the words were kept, or one that came
  // from its words or from another device.
  function backup() {
    const record = own()
    if (!record) return 'unknown'
    return record.sealedWords ? 'needed' : 'confirmed'
  }

  // The words, for one screen to show, and the account they open. No HTTP route returns them.
  function reveal() {
    const { idVault, seedHex, locked } = account()
    if (locked) throw lockedError()
    const sealed = idVault && own()?.sealedWords
    const mnemonic = sealed ? open(sealed) : ''
    // Anyone who can write identity.json can seal other words to this account's public key, so only its own are shown.
    if (parseOptionalSeed({ mnemonic }, false) !== seedHex) throw noWordsError()
    return { mnemonic, channelKey: idVault.channelKey, accountKey: idVault.accountKey }
  }

  // Erases the words once the person has saved them. It takes the words, not a yes: only a caller that holds the words
  // of the open account can erase its last copy here, and a screen left open across an account switch cannot.
  function confirm({ mnemonic = '' } = {}) {
    const { idVault, seedHex, locked } = account()
    if (locked) throw lockedError()
    if (!idVault || parseOptionalSeed({ mnemonic }, false) !== seedHex) throw wrongWordsError()
    const before = recovery
    recovery = { channelKey: idVault.channelKey, sealedWords: '' }
    try {
      save()
    } catch (err) {
      recovery = before
      throw err
    }
    onUpdate?.()
    return { wordsBackup: backup() }
  }

  return { record: () => recovery, keep, sealLegacy, backup, reveal, confirm }
}
