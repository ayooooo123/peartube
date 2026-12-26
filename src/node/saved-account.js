// The account saved on this device outranks what an app's settings still say. Settings are written after the engine, so
// a crash can leave the words or the channel key of the account before. This keeps what tells them apart: the seeds of
// earlier accounts, so that a change can be undone, and the channels that those accounts had open.
import b4a from 'b4a'
import sodium from 'sodium-native'
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { deriveIdentityFromSeed } from '../mnemonic.js'
import { readJsonState, writeJsonState } from '../state-file.js'
import { createVaultManager } from '../vault.js'
import { parseOptionalSeed } from './seed-input.js'
import { openIdentityFolder } from './storage-format.js'

// Folders whose account changed in this process: the app may not have saved its settings since.
const changedHere = new Set()

export function channelOfSeed(seedHex) {
  const derived = deriveIdentityFromSeed(seedHex)
  try {
    return derived.channelKey
  } finally {
    derived.zeroize()
  }
}

// Throws when Create would refuse new words for this folder: it holds an account that somebody used, a vault, or an
// identity that this engine cannot read. Reads only, so that an app can ask before it shows any words.
export function assertRoomForNewAccount(storage) {
  const vault = createVaultManager(storage)
  const { saved } = openIdentityFolder(storage, vault)
  const seed = String(saved.masterSeed || '')
  const unused = seed && saved.autoAccount && saved.autoAccount === channelOfSeed(seed)
  if (vault.isConfigured() || ((seed || saved.mnemonic) && !unused)) {
    throw accountError('ACCOUNT_EXISTS', 'this device already has an account; nothing was changed')
  }
}

export const accountError = (code, message) =>
  Object.assign(new Error(`${code}: ${message}`), { code })

export function readSavedSeed(identityFile, vault) {
  const options = { onMissing: () => ({}), quarantine: false }
  if (!vault.isConfigured()) return readJsonState(identityFile, options).masterSeed
  const { nonce, ct } = readJsonState(vault.vaultFile, options)
  return vault.decryptPayload(nonce, ct)?.masterSeed
}

// Write the replacement immediately so a kill always leaves a usable account. Only a rejected
// start restores the old records. Never put a backup beside the identity, even temporarily.
export function startReplacement() {
  const records = new Map()
  const read = (file) => readJsonState(file, { onMissing: null, quarantine: false })
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

  function check(file, record) {
    const current = read(file)
    if (!same(current, record.expected) && !same(current, record.pending)) {
      throw accountError('ACCOUNT_CHANGED', 'The saved account changed during startup')
    }
    return current
  }

  return {
    begin(identityFile, vaultFile) {
      for (const file of [identityFile, vaultFile]) {
        const expected = read(file)
        records.set(file, { before: expected, expected })
      }
      // A cut-off vault setup can leave legacy plaintext behind. Never restore those copies.
      if (records.get(vaultFile).before) {
        const identity = records.get(identityFile)
        identity.before = { ...identity.before, masterSeed: '', accessKeys: {} }
        delete identity.before.mnemonic
        delete identity.before.previousSeeds
      }
    },
    stage(file, value) {
      const record = records.get(file)
      if (!record) return
      record.expected = check(file, record)
      record.pending = value
    },
    rollback() {
      // Check both files before changing either. A later writer, including another vault,
      // owns its state. A failed rename may have landed before its directory sync failed.
      for (const [file, record] of records) record.current = check(file, record)
      for (const [file, { before, current, pending }] of records) {
        if (pending && !same(current, before)) writeJsonState(file, before, { mode: 0o600 })
      }
    },
    clear: () => records.clear()
  }
}

// `openChannel`: the channel this account last opened, when it is not its own (a granted writer, a follower).
// `leftChannels`: the channels of the accounts before it, until the app is seen to have saved newer settings.
export function createSavedAccount(storage, { openChannel = '', leftChannels = [] } = {}) {
  let open = openChannel
  let left = new Set(leftChannels)
  let seeds = new Map()

  return {
    channelFields: () => ({
      ...(open ? { openChannel: open } : {}),
      ...(left.size ? { leftChannels: [...left] } : {})
    }),
    seedFields: () => (seeds.size ? { previousSeeds: [...seeds.values()] } : {}),
    loadSeeds(list) {
      seeds = new Map((list || []).map((seed) => [channelOfSeed(seed), seed]))
    },
    previous: () => [...seeds.keys()],
    // The account changes: the old seed is kept until it is the account again.
    replace(oldSeed, nextSeed) {
      const old = channelOfSeed(oldSeed)
      const next = channelOfSeed(nextSeed)
      seeds.set(old, oldSeed)
      seeds.delete(next)
      left.add(old)
      if (open) left.add(open)
      left.delete(next)
      open = ''
      changedHere.add(storage)
    },
    snapshot() {
      const before = { open, left: new Set(left), seeds: new Map(seeds) }
      return () => {
        ;({ open, left, seeds } = before)
      }
    },
    // The channel a start opens for the settings' `tracker`: the account's own one when the key was left behind by
    // another account, else the key as it is. A relay, a follower or a granted writer names another channel on purpose.
    isLeftover: (tracker, wordsChannel) => left.has(tracker) || tracker === wordsChannel,
    // Settings read by a new process that name another channel were saved after the change: nothing is left behind.
    settingsCaughtUp() {
      if (!left.size || changedHere.has(storage)) return false
      left.clear()
      return true
    },
    opened(channel, own) {
      const next = channel === own ? '' : channel
      if (next === open) return false
      open = next
      return true
    }
  }
}

// What the words and the channel key in an app's settings are to the saved account. `current()`: the identity as it is
// now, with `open` the channel of the open account and `own` the same also while its vault is locked.
export function createSettingsAccount({ storage, account, wordsChannel, current, markDirty }) {
  // Read back from the file: a failed first save must not cost the only copy of the words.
  function onDisk({ dirty, vault, open }) {
    if (dirty) return false
    if (vault.isConfigured()) return true
    try {
      return channelOfSeed(parseOptionalSeed(openIdentityFolder(storage, vault).saved)) === open
    } catch {
      return false
    }
  }

  // An app removes the words from its settings on 'same' and 'kept' only.
  function wordsState(now) {
    if (!wordsChannel) return ''
    if (now.vault.isLocked()) return 'locked'
    if (account.previous().includes(wordsChannel)) return 'kept'
    if (now.open !== wordsChannel) return 'different'
    return onDisk(now) ? 'same' : 'unsaved'
  }

  return {
    // The channel to open for the settings' `tracker`. '' stands for none named.
    startChannel(tracker) {
      const key = String(tracker || '')
        .trim()
        .toLowerCase()
      const { own, vault } = current()
      if (!key || key === own || !own) return key
      if (account.isLeftover(key, wordsChannel)) return own
      if (account.settingsCaughtUp() && !vault.isLocked()) markDirty()
      return key
    },
    noteOpened(channel) {
      const { open } = current()
      if (open && account.opened(channel, open)) markDirty()
    },
    usesWords: () => Boolean(wordsChannel) && current().open === wordsChannel,
    // `accountChannel` differs from the open channel for a follower, and after a crash of an older app during a link.
    accountStatus() {
      const now = current()
      return { settingsAccount: wordsState(now), accountChannel: now.own }
    }
  }
}

function snapshotRawFile(file) {
  const existed = existsSync(file)
  return { file, existed, raw: existed ? readFileSync(file) : null }
}

function restoreRawFile({ file, existed, raw }) {
  if (existed && raw) {
    writeFileSync(file + '.tmp', raw, { mode: 0o600 })
    renameSync(file + '.tmp', file)
  } else if (!existed) {
    try {
      unlinkSync(file)
      // ast-grep-ignore: js-no-empty-catch -- file may not exist if rolled back before write
    } catch {}
  }
}

// Captures identity.json, vault.enc, and in-memory seed state before an account switch so a failed switch
// can restore both files and wipe every copied secret buffer on commit or rollback.
export function createSeedSwitch({ identityFile, vaultFile, currentSeedHex, restoreState }) {
  const idSnap = snapshotRawFile(identityFile)
  const vaultSnap = snapshotRawFile(vaultFile)
  const prevSeedBuf = currentSeedHex ? b4a.from(currentSeedHex, 'hex') : null
  let settled = false
  const cleanup = () => {
    if (prevSeedBuf) sodium.sodium_memzero(prevSeedBuf)
    if (idSnap.raw) sodium.sodium_memzero(idSnap.raw)
    if (vaultSnap.raw) sodium.sodium_memzero(vaultSnap.raw)
  }
  return {
    commit() {
      if (settled) return
      settled = true
      cleanup()
    },
    rollback() {
      if (settled) return
      settled = true
      try {
        restoreState({
          prevSeedHex: prevSeedBuf ? b4a.toString(prevSeedBuf, 'hex') : '',
          restoreVaultFile: () => restoreRawFile(vaultSnap),
          restoreIdentityFile: () => restoreRawFile(idSnap)
        })
      } finally {
        cleanup()
      }
    }
  }
}

// A node that fails partway through opening closes what it opened, so the same storage can be opened again.
export async function runNodeStart(opts, open, finishStart = null) {
  const undo = []
  const replacement = opts.replaceAccount === true ? startReplacement() : null
  try {
    const node = await open(opts, undo, replacement)
    // Once open, the worklet owns close(). Its peer API and first report can still reject the start.
    undo.length = 0
    return finishStart ? await finishStart(node) : node
  } catch (err) {
    for (const fn of undo.reverse()) {
      try {
        await fn()
      } catch (closeErr) {
        void closeErr
      }
    }
    try {
      replacement?.rollback()
    } catch (failure) {
      const message = 'Could not restore the previous account'
      throw Object.assign(accountError('ACCOUNT_ROLLBACK_FAILED', message), { cause: failure })
    }
    throw err
  } finally {
    replacement?.clear()
  }
}
