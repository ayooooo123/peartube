// Keeps this node connected to the Home relay over the LAN, so that a search asks the relay at once. The public DHT may
// not connect the two: a relay behind another NAT or a VPN fails to punch, and mDNS does not leave a subnet.
//   The relay's /v1/status gives its LAN endpoint, read again before each dial because the port changes on a restart.
//   It is dialed only when it is the host of the configured URL: a status cannot point this node at another address.
// Only the Relay URL matters here. The `enabled` switch beside it says where saves go (manager.js).
// Away from home the URL's private address can be a stranger's machine: the request carries no token and follows no
// redirect, and what is not a relay's status ends the try.
// Nothing here is awaited by a search, and with no URL set nothing runs.
import { lookup } from 'node:dns'
import { isIPv4 } from 'node:net'
import b4a from 'b4a'
import { HEX64, str } from '../protocol.js'
import { httpJson } from './http-client.js'

const RETRY_MIN_MS = 1000
const HOME_MAX_MS = 60_000 // the longest wait on the network where the relay was last connected
const AWAY_MAX_MS = 15 * 60_000 // and on any other
const LOOK_MS = 30_000 // a waiting retry looks this often whether the device is on another network
const STATUS_TIMEOUT_MS = 5000
const MAX_STATUS_BYTES = 1024 * 1024
const STABLE_MS = 30_000 // a connection that lasted this long starts the backoff again when it closes

export const homeRelayAuth = (token) => (token ? { authorization: `Bearer ${token}` } : {})

// Starts a save on the home relay: POST /v1/acquire with [body].
export async function homeRelayAcquire(relay, body, allowPrivate) {
  if (!relay.enabled || !relay.url) {
    throw Object.assign(new Error('Home relay is not enabled or configured'), { status: 400 })
  }
  const res = await httpJson(`${relay.url.replace(/\/+$/, '')}/v1/acquire`, {
    method: 'POST',
    headers: homeRelayAuth(relay.apiToken),
    body,
    timeoutMs: 15_000,
    allowPrivate,
    allowLan: true
  })
  if (res.status === 401) {
    throw Object.assign(new Error('Enter the token of your home relay on this device.'), {
      status: 502
    })
  }
  if (res.status < 200 || res.status >= 300) {
    throw Object.assign(
      new Error(res.data?.error || `Home relay refused acquire (HTTP ${res.status})`),
      { status: 502 }
    )
  }
  return { target: 'relay', job: res.data, id: body.id, title: body.title }
}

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
  homeMaxMs = HOME_MAX_MS,
  awayMaxMs = AWAY_MAX_MS,
  lookMs = LOOK_MS
}) {
  let target = '' // the URL in use, '' when there is none
  let run = 0 // counts targets; work of an older one ends
  let busy = false
  let conn = null
  let lastKey = null // the relay's proven key, for this target
  let network = '' // this node's own LAN endpoint at the last try; another network gives another one
  let home = '' // the one at the last connection
  let wait = retryMinMs
  let timer = null
  let reported = ''

  // Without LAN discovery there is no socket to dial from, and private routing dials no address directly.
  function ownEndpoint() {
    const node = getNode?.()
    const lan = node?.homeRelay && !node.privateRouting ? node.lanEndpoint() : null
    return lan ? `${lan.host}:${lan.port}` : ''
  }

  async function connect(live) {
    if (!network) return null
    const url = new URL(`${target.replace(/\/+$/, '')}/v1/status`)
    // A user and password in the URL would go out as an Authorization header.
    url.username = url.password = ''
    const [res, own] = await Promise.all([
      httpJson(url.href, {
        timeoutMs: STATUS_TIMEOUT_MS,
        maxBytes: MAX_STATUS_BYTES,
        allowPrivate,
        allowLan: true,
        allowHop: () => false
      }),
      addressesOf(url.hostname)
    ])
    if (res.status !== 200 || !res.data) throw new Error(`Home relay answered HTTP ${res.status}`)
    const { lan, peerKey, channel, sources } = res.data
    if (!lan?.host || !lan.port) throw new Error('Home relay has no LAN endpoint')
    if (!own.includes(lan.host))
      throw new Error('Home relay names a LAN address other than its own')
    const followed = Array.isArray(sources) ? sources : []
    return getNode()?.homeRelay.connect({
      host: lan.host,
      port: lan.port,
      key: str(peerKey, HEX64) ? peerKey : null,
      lastKey,
      live,
      channels: [channel, ...followed.filter((s) => s?.kind === 'channel').map((s) => s.key)]
    })
  }

  function report(reason) {
    if (reason && reason !== reported)
      console.error(JSON.stringify({ msg: 'home relay not connected', error: reason }))
    reported = reason
  }

  function retry() {
    const due = Date.now() + wait
    wait = Math.min(wait * 2, network && network === home ? homeMaxMs : awayMaxMs)
    const look = () => {
      const left = due - Date.now()
      if (ownEndpoint() !== network) wait = retryMinMs
      else if (left > 0) {
        timer = setTimeout(look, Math.min(left, lookMs))
        timer.unref?.()
        return
      }
      attempt()
    }
    clearTimeout(timer)
    timer = setTimeout(look, Math.min(due - Date.now(), lookMs))
    timer.unref?.()
  }

  async function attempt() {
    clearTimeout(timer)
    const mine = run
    busy = true
    network = ownEndpoint()
    let opened = null
    let reason = ''
    try {
      opened = await connect(() => mine === run)
    } catch (err) {
      reason = err?.message || String(err)
    }
    if (mine !== run) {
      getNode?.()?.homeRelay?.close(opened)
      return
    }
    busy = false
    report(reason)
    if (!opened || opened.destroyed) {
      retry()
      return
    }
    conn = opened
    home = network
    lastKey = b4a.toString(opened.remotePublicKey, 'hex')
    const at = Date.now()
    opened.once('close', () => {
      if (mine !== run) return
      conn = null
      if (Date.now() - at >= STABLE_MS) wait = retryMinMs
      retry()
    })
  }

  // Follows the URL, and dials at once unless a connection is open or a dial runs. Called when the node starts and
  // when the configuration changes.
  function update() {
    const { url } = store.get().homeRelay
    if (url !== target) {
      close()
      target = url
    }
    if (!target || busy || conn) return
    wait = retryMinMs
    attempt()
  }

  // Stops the retries and closes the connection that this link opened.
  function close() {
    run++
    clearTimeout(timer)
    getNode?.()?.homeRelay?.close(conn)
    target = home = reported = ''
    busy = false
    conn = lastKey = null
  }

  return { update, close }
}
