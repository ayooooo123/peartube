#!/usr/bin/env bare
// Real pinned-Bare benchmark adapter for PearTube (Phase 1).
// Refuses to run under Node.js so JS trials always execute on the actual Bare runtime.
// Modes:
//   seed  <fixture_file> [ready_json_path]  — publishes fixture over loopback LAN, waits for stdin EOF
//   serve <config.json>                     — opens fresh uncached store, dials fixed seeder, emits
//                                             HTTP stream URL for external verifier, never hashes in-process
if (typeof Bare === 'undefined') {
  console.error('bare_receiver.mjs must run on the pinned Bare runtime, not Node.js')
  process.exit(2)
}

await import('bare-process/global')
const { createReadStream, mkdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
const { default: os } = await import('node:os')
const { join } = await import('node:path')
const { default: b4a } = await import('b4a')
const { default: hypercoreCrypto } = await import('hypercore-crypto')
const { createNode } = await import('../../src/index.js')
const { createLan } = await import('../../src/lan.js')

const emit = (obj) => {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
}

const noopAdapter = {
  advertise: async () => ({ stop: async () => {} }),
  browse: async () => ({ stop: async () => {} })
}

function makeTempStorage(prefix) {
  const suffix = b4a.toString(hypercoreCrypto.randomBytes(8), 'hex')
  const dir = join(os.tmpdir(), `${prefix}-${suffix}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

function collectPeerMetrics(node) {
  const peers = []
  let peerRxSum = 0
  for (const conn of node.peerConnections()) {
    const raw = conn.rawStream
    const rx = Number(raw?.bytesReceived || 0)
    peerRxSum += rx
    peers.push({
      key: conn.remotePublicKey ? b4a.toString(conn.remotePublicKey, 'hex') : null,
      connected: Boolean(conn.connected),
      host: raw?.remoteHost || null,
      rxBytes: rx,
      rtt: raw?.rtt ?? null,
      retransmits: raw?.retransmits ?? null
    })
  }
  const status = node.status()
  const statusRx = Number(status?.rxBytes || 0)
  return {
    status,
    peers,
    peer_rx_bytes: Math.max(peerRxSum, statusRx),
    active_streams: Number(node.blobServer?.activeStreams || 0)
  }
}

async function waitForPeers(node, expectedCount, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const connected = [...node.peerConnections()].filter((p) => p.connected).length
    if (connected >= expectedCount) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`LAN peer connect timeout after ${timeoutMs}ms`)
}

function waitStdinCommands(onLine) {
  return new Promise((resolve) => {
    let buf = ''
    process.stdin.on('data', (chunk) => {
      buf += b4a.toString(chunk, 'utf8')
      let nl = buf.indexOf('\n')
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line && onLine) onLine(line)
        nl = buf.indexOf('\n')
      }
    })
    process.stdin.once('end', () => {
      const tail = buf.trim()
      if (tail && onLine) onLine(tail)
      resolve()
    })
    process.stdin.resume()
  })
}

async function runSeed(filePath, outConfigPath) {
  if (!filePath) {
    console.error('usage: bare_receiver.mjs seed <fixture_file> [out_json]')
    process.exit(2)
  }
  const storage = makeTempStorage('pt-bench-seed')
  const node = await createNode({
    storage,
    bootstrap: [{ host: '127.0.0.1', port: 9 }],
    streamHost: '127.0.0.1',
    streamPort: 0,
    worklet: false,
    lan: (keyPair) => createLan({ host: '127.0.0.1', keyPair, adapter: noopAdapter })
  })
  let closeErr = null
  try {
    const entry = await node.put(
      { id: 'imdb:tt0000001', title: 'Bench Fixture' },
      createReadStream(filePath)
    )
    const peer = node.lanEndpoint()
    if (!peer) throw new Error('seeder failed to expose loopback LAN endpoint')
    const payload = {
      event: 'seed',
      pid: process.pid,
      runtime: 'bare',
      bare_version: Bare.version || 'unknown',
      peer,
      entry
    }
    if (outConfigPath) {
      writeFileSync(outConfigPath, JSON.stringify(payload, null, 2), { mode: 0o600 })
    }
    emit(payload)
    await waitStdinCommands(null)
  } finally {
    try {
      await node.close()
    } catch (err) {
      closeErr = err
    }
    rmSync(storage, { recursive: true, force: true })
  }
  if (closeErr) throw closeErr
}

async function runServe(configPath) {
  if (!configPath) {
    console.error('usage: bare_receiver.mjs serve <config.json>')
    process.exit(2)
  }
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const storage = makeTempStorage('pt-bench-serve')
  const host = config.host || '127.0.0.1'
  const node = await createNode({
    storage,
    bootstrap: [{ host: '127.0.0.1', port: 9 }],
    streamHost: '127.0.0.1',
    streamPort: 0,
    worklet: config.worklet !== false,
    lan: (keyPair) => createLan({ host, keyPair, adapter: noopAdapter })
  })
  let closeErr = null
  try {
    const peers = Array.isArray(config.peers) ? config.peers : []
    const allowed = new Set(peers.map((p) => p.publicKey))
    // Direct dials have no shared discovery topics. Attach only the fixture core;
    // the HTTP Range request still drives all block downloads.
    const core = await node.blobCore(config.entry.blobs)
    node.onConnection((socket) => {
      const hex = socket.remotePublicKey ? b4a.toString(socket.remotePublicKey, 'hex') : ''
      if (!allowed.has(hex)) return socket.destroy()
      core.replicate(socket)
    })
    node.setAllowedPeers([...allowed])
    if (peers.length > 0 && !config.skipConnect) {
      await Promise.all(
        peers.map((p) => node.connectPeer(p.publicKey, { lan: { host: p.host, port: p.port } }))
      )
      await waitForPeers(node, peers.length, Number(config.connectTimeoutMs || 30000))
    }
    const before = collectPeerMetrics(node)
    if (Number(before.status?.cachedBytes || 0) !== 0) {
      throw new Error(`receiver must start uncached, got cachedBytes=${before.status.cachedBytes}`)
    }
    await node.ensureStreamServer()
    const url = await node.streamUrl(config.entry)
    if (!url) throw new Error('streamUrl returned empty URL')
    emit({
      event: 'ready',
      pid: process.pid,
      runtime: 'bare',
      bare_version: Bare.version || 'unknown',
      storage,
      url,
      peer_rx_bytes: before.peer_rx_bytes,
      active_streams: before.active_streams,
      status: before.status
    })
    await waitStdinCommands((cmd) => {
      if (cmd === 'stats') {
        const snap = collectPeerMetrics(node)
        emit({ event: 'stats', ...snap })
      }
    })
    const after = collectPeerMetrics(node)
    emit({
      event: 'final',
      pid: process.pid,
      runtime: 'bare',
      bare_version: Bare.version || 'unknown',
      peer_rx_bytes: after.peer_rx_bytes,
      active_streams: after.active_streams,
      status: after.status,
      peers: after.peers
    })
  } finally {
    try {
      await node.close()
    } catch (err) {
      closeErr = err
    }
    rmSync(storage, { recursive: true, force: true })
  }
  if (closeErr) throw closeErr
}

const mode = process.argv[2]
try {
  if (mode === 'seed') {
    await runSeed(process.argv[3], process.argv[4])
  } else if (mode === 'serve') {
    await runServe(process.argv[3])
  } else {
    console.error(`unknown mode: ${mode || '(missing)'}; expected 'seed' or 'serve'`)
    process.exit(2)
  }
  process.exit(0)
} catch (err) {
  console.error(err?.stack || String(err))
  process.exit(1)
}
