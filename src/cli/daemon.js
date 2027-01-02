import { once } from 'node:events'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createExternalStreaming } from '../external/manager.js'
import { createApi } from '../http.js'
import { createNode } from '../index.js'
import { safeEqual } from '../protocol.js'
import { cacheCandidate, capabilities, publicIdentity } from './client.js'

const relayReads = new Set([
  '/v1/status',
  '/v1/entries',
  '/v1/sources',
  '/v1/diagnostics',
  '/v1/blob'
])

function send(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

async function inspect(node, external, path, key) {
  switch (path) {
    case '/v1/identity':
      return publicIdentity(await node.identity())
    case '/v1/external/config':
      return { capabilities: capabilities(external.capabilities()) }
    case '/v1/cli/storage':
      return node.storageBreakdown()
    case '/v1/cli/pins':
      return { pins: await node.pins() }
    case '/v1/cli/cores':
      return { seedable: node.seedableCores({ includeCached: true }) }
    case '/v1/cli/blob': {
      if (!key) return null
      const entry = await node.findEntry(key)
      if (!entry?.blob || !entry.blobs) return null
      const { blockOffset, blockLength, byteLength } = entry.blob
      return {
        key,
        core: entry.blobs,
        blockOffset,
        blockLength,
        byteLength,
        heldBytes: await node.heldBytes(entry),
        health: node.entryHealth(entry)
      }
    }
    case '/v1/cli/peers':
      return {
        connections: Array.from(node.peerConnections(), (conn) => ({
          peer: conn.remotePublicKey?.toString('hex').slice(0, 12),
          lan: node.isLanConnection(conn),
          rxBytes: conn.rawBytesRead,
          txBytes: conn.rawBytesWritten
        }))
      }
  }
}

// Like the relay's HTTPS bridge, delegate requests to createApi without binding its full admin API.
export async function serveNode(node, { port = 0, token, external }) {
  const api = createApi({
    node,
    apiToken: token,
    extraStatus: () => ({
      cliVersion: 1,
      privateRouting: node.privateRouting,
      telemetry: node.telemetry()
    })
  })
  const server = createServer(async (req, res) => {
    try {
      // Reject browser requests (including preflight) and DNS rebinding even on a single-user machine.
      if (
        req.headers.host !== `127.0.0.1:${req.socket.localPort}` ||
        req.headers.origin ||
        req.headers['x-peartube-cli'] !== '1'
      ) {
        return send(res, 403, { error: 'Local client required' })
      }
      if (token && !safeEqual(req.headers.authorization, `Bearer ${token}`)) {
        return send(res, 401, { error: 'Unauthorized' })
      }
      const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1')
      const key = searchParams.get('key')
      if (req.method === 'GET') {
        if (relayReads.has(pathname)) return api.emit('request', req, res)
        const result = await inspect(node, external, pathname, key)
        if (result) return send(res, 200, result)
      } else if (req.method === 'POST' && pathname === '/v1/cli/evict' && key?.trim()) {
        // clearCache(null) is global. Never let an omitted or empty key reach it.
        cacheCandidate(await node.search(), key)
        return send(res, 200, await node.clearCache(key))
      }
      send(res, 404, { error: 'Not available' })
    } catch (err) {
      send(res, 400, { error: err.message })
    }
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return {
    port: server.address().port,
    async close() {
      const closed = once(server, 'close')
      server.close()
      // Drain active storage requests before releasing the store.
      const deadline = setTimeout(() => server.closeAllConnections(), 10000)
      try {
        await closed
      } finally {
        clearTimeout(deadline)
      }
    }
  }
}

export async function openDaemon({
  storage,
  port,
  token,
  sources = [],
  online = false,
  bootstrap = online ? undefined : []
}) {
  await mkdir(storage, { recursive: true, mode: 0o700 })
  let node
  let server
  // Capability inspection only. Do not start a torrent engine, jobs, mirrors or provider sessions.
  const external = createExternalStreaming({ storage, getNode: () => node })
  async function close() {
    try {
      await server?.close()
      await external.close()
    } finally {
      await node?.close()
    }
  }
  try {
    node = await createNode({
      storage,
      sources,
      bootstrap,
      shareMagnetIndex: external.capabilities().p2pMagnetIndex
    })
    server = await serveNode(node, { port, token, external })
    return { port: server.port, close }
  } catch (err) {
    await close()
    throw err
  }
}
