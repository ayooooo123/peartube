// Keeps this node connected to the Home relay over the LAN, so that a search asks the relay at once. The public DHT may
// not connect the two: a relay behind another NAT or a VPN fails to punch, and mDNS does not leave a subnet.
//   The relay's /v1/status gives its LAN endpoint, read again before each dial because the port changes on a restart.
//   It is dialed only when it is the host of the configured URL: a status cannot point this node at another address.
// Nothing here is awaited by a search, and with no Home relay URL set nothing runs.
import { lookup } from 'node:dns'
import { isIPv4 } from 'node:net'
import b4a from 'b4a'
import { HEX64, str } from '../protocol.js'
import { httpJson } from './http-client.js'

const RETRY_MIN_MS = 1000
const RETRY_MAX_MS = 60_000
const STATUS_TIMEOUT_MS = 5000
const STABLE_MS = 30_000 // a connection that lasted this long starts the backoff again when it closes

export const homeRelayAuth = (token) => (token ? { authorization: `Bearer ${token}` } : {})

function addressesOf(host) {
  if (isIPv4(host)) return Promise.resolve([host])
  return new Promise((resolve, reject) => {
    lookup(host, { all: true, family: 4 }, (err, list) =>
      err ? reject(err) : resolve(list.map((a) => a.address))
    )
  })
}

export function createHomeRelayLink({
  getNode,
  store,
  allowPrivate,
  retryMinMs = RETRY_MIN_MS,
  retryMaxMs = RETRY_MAX_MS
}) {
  let target = '' // the URL and token in use, '' when there is none
  let run = 0 // counts targets; work of an older one ends
  let busy = false
  let conn = null
  let lastKey = null // the relay's proven key, for this target
  let wait = retryMinMs
  let timer = null
  let reported = ''

  async function connect() {
    const node = getNode?.()
    // Without LAN discovery there is no socket to dial from, and private routing dials no address directly.
    if (!node?.connectHomeRelay || node.privateRouting || !node.hasLan()) return null
    const { url, apiToken } = store.get().homeRelay
    const base = url.replace(/\/+$/, '')
    const [res, own] = await Promise.all([
      httpJson(`${base}/v1/status`, {
        headers: homeRelayAuth(apiToken),
        timeoutMs: STATUS_TIMEOUT_MS,
        allowPrivate,
        allowLan: true
      }),
      addressesOf(new URL(base).hostname)
    ])
    if (res.status !== 200 || !res.data) throw new Error(`Home relay answered HTTP ${res.status}`)
    const { lan, peerKey, channel, sources } = res.data
    if (!lan?.host || !lan.port) throw new Error('Home relay has no LAN endpoint')
    if (!own.includes(lan.host))
      throw new Error('Home relay names a LAN address other than its own')
    const followed = Array.isArray(sources) ? sources : []
    return node.connectHomeRelay({
      host: lan.host,
      port: lan.port,
      key: str(peerKey, HEX64) ? peerKey : null,
      lastKey,
      channels: [channel, ...followed.filter((s) => s?.kind === 'channel').map((s) => s.key)]
    })
  }

  function report(reason) {
    if (reason && reason !== reported)
      console.error(JSON.stringify({ msg: 'home relay not connected', error: reason }))
    reported = reason
  }

  function retry() {
    clearTimeout(timer)
    timer = setTimeout(attempt, wait)
    timer.unref?.()
    wait = Math.min(wait * 2, retryMaxMs)
  }

  async function attempt() {
    clearTimeout(timer)
    const mine = run
    busy = true
    let opened = null
    let reason = ''
    try {
      opened = await connect()
    } catch (err) {
      reason = err?.message || String(err)
    }
    if (mine !== run) return
    busy = false
    report(reason)
    if (!opened || opened.destroyed) {
      retry()
      return
    }
    conn = opened
    lastKey = b4a.toString(opened.remotePublicKey, 'hex')
    const at = Date.now()
    opened.once('close', () => {
      if (mine !== run) return
      conn = null
      if (Date.now() - at >= STABLE_MS) wait = retryMinMs
      retry()
    })
  }

  // Follows the setting, and dials at once unless a connection is open or a dial runs. Called when the node starts and
  // when the configuration changes.
  function update() {
    const { enabled, url, apiToken } = store.get().homeRelay
    const next = enabled && url ? JSON.stringify([url, apiToken]) : ''
    if (next !== target) {
      close()
      target = next
    }
    if (!target || busy || conn) return
    wait = retryMinMs
    attempt()
  }

  // Stops dialing. An open connection stays: something may be playing from it.
  function close() {
    run++
    clearTimeout(timer)
    target = ''
    busy = false
    conn = null
    lastKey = null
    reported = ''
  }

  return { update, close }
}
