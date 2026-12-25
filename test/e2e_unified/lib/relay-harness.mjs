import { spawn } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import createTestnet from 'hyperdht/testnet.js'
import { page } from '../../../src/ui.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(HERE, '../../..')
const require = createRequire(import.meta.url)
const MAX_LOG_LINES = 200

const PROJECTS_ROOT = join(REPO_ROOT, '..')

const RUST_CANDIDATES = [
  join(PROJECTS_ROOT, 'peartube-native-vault/target/release/peartube-relay'),
  join(PROJECTS_ROOT, 'peartube-native-vault/target/debug/peartube-relay'),
  join(PROJECTS_ROOT, 'peartube-native-stack/target/release/peartube-relay'),
  join(PROJECTS_ROOT, 'peartube-native-stack/target/debug/peartube-relay')
]

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

export async function startTestnet(count = 3) {
  const testnet = await createTestnet(count)
  const bootstrap = testnet.bootstrap.map((b) => `${b.host}:${b.port}`).join(',')
  return {
    bootstrap,
    bootstrapList: testnet.bootstrap,
    nodes: testnet.nodes,
    async close() {
      await testnet.destroy()
    }
  }
}

export async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-e2e-'))
  try {
    return await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function resolveRelayCommand(runtime, env) {
  if (runtime === 'js') {
    let bareBin = ''
    try {
      bareBin = require('bare-runtime')()
    } catch {
      bareBin = join(REPO_ROOT, 'node_modules/.bin/bare')
    }
    const script = join(REPO_ROOT, 'bin/relay.js')
    if (!bareBin || !existsSync(bareBin)) throw new Error(`Bare binary not found at ${bareBin}`)
    return { cmd: bareBin, args: [script], cwd: REPO_ROOT }
  }
  if (runtime === 'rust') {
    const explicit = env.PEARTUBE_RELAY_BIN || process.env.PEARTUBE_RELAY_BIN || ''
    if (explicit) {
      if (!existsSync(explicit)) throw new Error(`PEARTUBE_RELAY_BIN not found: ${explicit}`)
      return { cmd: explicit, args: [], cwd: dirname(explicit) }
    }
    const found = RUST_CANDIDATES.find((p) => existsSync(p))
    if (!found)
      throw new Error(`Rust peartube-relay binary not found in: ${RUST_CANDIDATES.join(', ')}`)
    return { cmd: found, args: [], cwd: REPO_ROOT }
  }
  throw new Error(`Unsupported relay runtime: ${runtime}`)
}

function stageRustWebDir() {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-e2e-web-'))
  try {
    cpSync(join(REPO_ROOT, 'web/assets'), dir, { recursive: true })
    writeFileSync(join(dir, 'index.html'), page, 'utf8')
    return dir
  } catch (err) {
    rmSync(dir, { recursive: true, force: true })
    throw err
  }
}

function buildRelayEnv(opts, ports, storageDir) {
  const { bootstrap = '127.0.0.1:1', token = '', cinemetaUrl = '', env = {} } = opts
  const baseEnv = {
    PATH: process.env.PATH || '',
    HOME: storageDir,
    PEARTUBE_STORAGE: storageDir,
    PEARTUBE_API_HOST: '127.0.0.1',
    PEARTUBE_API_PORT: String(ports.apiPort),
    PEARTUBE_HTTPS_PORT: '0',
    PEARTUBE_DHT_PORT: '0',
    PEARTUBE_BOOTSTRAP: bootstrap || '127.0.0.1:1',
    PEARTUBE_LAN_HOST: '',
    PEARTUBE_ALLOW_PRIVATE_URLS: '1',
    PEARTUBE_PRIVATE_RELAY: '0',
    PEARTUBE_PRIVATE_ROUTING: '0',
    PEARTUBE_DIRECTORY: '0',
    PEARTUBE_HIVERELAY_DISCOVER: '0'
  }
  if (ports.webDir) baseEnv.PEARTUBE_WEB_DIR = ports.webDir
  if (token) baseEnv.PEARTUBE_API_TOKEN = token
  if (cinemetaUrl) baseEnv.PEARTUBE_CINEMETA_URL = cinemetaUrl
  return { ...baseEnv, ...env }
}

function pushLog(buf, line) {
  if (buf.length >= MAX_LOG_LINES) buf.shift()
  buf.push(line)
}

function waitForExit(proc, timeoutMs) {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      proc.removeListener('exit', onExit)
      resolve(false)
    }, timeoutMs)
    function onExit() {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(true)
    }
    proc.once('exit', onExit)
  })
}

function killTree(proc, sig) {
  if (process.platform !== 'win32' && proc.pid) {
    try {
      process.kill(-proc.pid, sig)
      return
    } catch {
      // Fall back to direct PID kill if process group already exited.
    }
  }
  try {
    proc.kill(sig)
  } catch {
    // Process already exited.
  }
}

async function stopProcess(proc, rls) {
  for (const rl of rls) rl.close()
  if (proc.exitCode !== null || proc.signalCode !== null) return
  killTree(proc, 'SIGTERM')
  const exited = await waitForExit(proc, 5_000)
  if (!exited && proc.exitCode === null && proc.signalCode === null) {
    killTree(proc, 'SIGKILL')
    await waitForExit(proc, 2_000)
  }
}

function createApiClient(baseUrl, token) {
  return async function apiJson(path, init = {}) {
    const headers = { ...init.headers }
    if (
      token &&
      !init.noAuth &&
      !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')
    ) {
      headers.authorization = `Bearer ${token}`
    }
    let body = init.body
    const isJsonPayload =
      body !== undefined &&
      body !== null &&
      typeof body === 'object' &&
      !Buffer.isBuffer(body) &&
      !(body instanceof Uint8Array)
    if (isJsonPayload) {
      body = JSON.stringify(body)
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'application/json'
      }
    }
    const signal = init.signal ?? AbortSignal.timeout(init.timeoutMs ?? 30_000)
    const res = await fetch(`${baseUrl}${path}`, {
      method: init.method || 'GET',
      headers,
      body,
      signal
    })
    const text = await res.text()
    let data = null
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        data = null
      }
    }
    return { status: res.status, headers: res.headers, data, text }
  }
}

function awaitReadyLine(proc, logs, timeoutMs) {
  const rlOut = createInterface({ input: proc.stdout })
  const rlErr = createInterface({ input: proc.stderr })
  const rls = [rlOut, rlErr]

  const promise = new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`Relay failed to become ready within ${timeoutMs}ms\n${logs.join('\n')}`))
    }, timeoutMs)

    const finishErr = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    }

    rlOut.on('line', (line) => {
      pushLog(logs, `[stdout] ${line}`)
      if (settled) return
      try {
        const parsed = JSON.parse(line)
        if (parsed && parsed.msg === 'relay ready') {
          settled = true
          clearTimeout(timer)
          resolve(parsed)
        }
      } catch {
        // Ignore non-JSON log lines.
      }
    })

    rlErr.on('line', (line) => {
      pushLog(logs, `[stderr] ${line}`)
    })

    proc.once('error', (err) => finishErr(err))
    proc.once('exit', (code, signal) => {
      finishErr(
        new Error(`Relay exited before ready (code=${code}, signal=${signal})\n${logs.join('\n')}`)
      )
    })
  })

  return { promise, rls }
}

export async function startRelay(opts = {}) {
  const runtime = opts.runtime || process.env.PEARTUBE_E2E_RUNTIME || 'js'
  // Settings and removals need a token; `token: ''` starts a relay without one.
  const token = opts.token ?? 'e2e-token'
  const startupTimeoutMs = opts.startupTimeoutMs ?? 60_000
  const envOverrides = opts.env || {}

  const apiPort = await freePort()
  const storageDir = mkdtempSync(join(tmpdir(), 'peartube-e2e-relay-'))
  chmodSync(storageDir, 0o700)

  const { cmd, args, cwd } = resolveRelayCommand(runtime, envOverrides)
  const exeWebDir = join(dirname(cmd), 'web')
  const hasBundledWeb = ['index.html', 'player-worker.js', 'peartube_web.wasm'].every((file) =>
    existsSync(join(exeWebDir, file))
  )
  const needsWebDir =
    runtime === 'rust' && !Object.hasOwn(envOverrides, 'PEARTUBE_WEB_DIR') && !hasBundledWeb
  const webDir = needsWebDir ? stageRustWebDir() : ''
  const cleanupDirs = () => {
    rmSync(storageDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    if (webDir) rmSync(webDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  const childEnv = buildRelayEnv({ ...opts, token }, { apiPort, webDir }, storageDir)
  let proc
  try {
    proc = spawn(cmd, args, {
      cwd,
      env: childEnv,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (err) {
    cleanupDirs()
    throw err
  }
  const logs = []
  const { promise: readyPromise, rls } = awaitReadyLine(proc, logs, startupTimeoutMs)

  let ready
  try {
    ready = await readyPromise
  } catch (err) {
    await stopProcess(proc, rls)
    cleanupDirs()
    throw err
  }

  const url = `http://127.0.0.1:${apiPort}`
  let closing = null
  return {
    url,
    token,
    storageDir,
    runtime,
    pid: proc.pid,
    ready,
    logs,
    apiJson: createApiClient(url, token),
    async close() {
      if (closing) return closing
      closing = (async () => {
        await stopProcess(proc, rls)
        cleanupDirs()
      })()
      return closing
    }
  }
}
