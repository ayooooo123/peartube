import b4a from 'b4a'
import { applied } from './channel.js'
import { isEmptyViewHead } from './dry-run.js'

// Why this device cannot save account entries now, '' when it can or when only a connection is missing.
// 'log-damaged': never again in this log. 'waits-for-device': this device holds no record of the account yet, and
// only another device of the account can send the first one. The apps show a text for each value.
function accountProblem({ bee, blindMirror, damaged }) {
  if (damaged) return 'log-damaged'
  if (!bee || blindMirror || bee.writable) return ''
  return isEmptyViewHead(bee) ? 'waits-for-device' : ''
}

export const damagedError = () =>
  Object.assign(new Error('Account log is damaged'), { code: 'ACCOUNT_LOG_DAMAGED' })

// Whether a write can be indexed now. A device that holds the account's records admits its own log without a peer.
export const canIndex = (bee, peers) => bee.writable || peers > 0 || !isEmptyViewHead(bee)

// Whether a write is admitted right now, by the same conditions the write path checks. A damaged log, a device that
// still waits for its first record with no peer to index it, a locked vault and a closing or suspended life all
// answer false, so a caller that saves on this flag never meets a rejection.
function writableNow(ctx, { bee, blindMirror, damaged, peers }) {
  return Boolean(
    bee &&
    !blindMirror &&
    !damaged &&
    !ctx.life.closing &&
    !ctx.life.suspended &&
    !ctx.identity.isVaultLocked() &&
    ctx.identity.idVault &&
    canIndex(bee, peers + ctx.net.peerConns.size)
  )
}

async function countRecords(bee) {
  let count = 0
  try {
    for await (const _ of bee.view.createReadStream({
      gte: b4a.from('a/'),
      lt: b4a.from('a/\xff')
    }))
      count++
  } catch {
    return 0
  }
  return count
}

// The keys of all devices that may write to the account, by the records this device holds. `openBee` gives the open
// account log, or null.
export async function accountWriterKeys(openBee) {
  const bee = openBee()
  if (!bee) throw new Error('Account sync unavailable while locked or suspended')
  const keys = []
  for await (const node of bee.view.createReadStream({
    gte: b4a.from('writer/'),
    lt: b4a.from('writer/\xff'),
    timeout: 5_000
  })) {
    keys.push(b4a.toString(node.key).slice(7))
  }
  if (openBee() !== bee) throw new Error('Account sync closed during the read')
  return keys
}

// `session` gives the open account; it can close or change while the records are counted.
export async function accountStatus(ctx, session) {
  const { bee } = session()
  let recordCount = 0
  if (bee) {
    await applied(bee).catch(() => {})
    if (bee === session().bee) recordCount = await countRecords(bee)
  }
  const now = session()
  return {
    open: Boolean(now.bee),
    problem: accountProblem(now),
    writable: writableNow(ctx, now),
    blindMirror: now.blindMirror,
    accountKey: now.accountKey,
    authenticatedPeers: now.peers,
    recordCount,
    lastSyncAt: now.lastSyncAt
  }
}
