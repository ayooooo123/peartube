import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import createTestnet from 'hyperdht/testnet.js'
import { freePort } from './common.mjs'

export const REPO_ROOT = new URL('../..', import.meta.url).pathname

export async function startBareRelay(
  t,
  {
    prefix = 'peartube-relay-',
    storage: explicitStorage = null,
    plugins = {},
    extraEnv = {},
    script = join(REPO_ROOT, 'bin/relay.js'),
    waitReady = false,
    useTestnet = true,
    keepProcessEnv = false
  } = {}
) {
  const testnet = useTestnet ? await createTestnet(3) : null
  const ownStorage = !explicitStorage
  const storage = explicitStorage || mkdtempSync(join(tmpdir(), prefix))
  if (Object.keys(plugins).length > 0) {
    mkdirSync(join(storage, 'plugins'), { recursive: true })
    for (const [file, source] of Object.entries(plugins)) {
      writeFileSync(join(storage, 'plugins', file), source)
    }
  }
  const apiPort = await freePort()
  const baseEnv = keepProcessEnv ? { ...process.env } : { PATH: process.env.PATH, HOME: storage }
  const proc = spawn(join(REPO_ROOT, 'node_modules/.bin/bare'), [script], {
    cwd: REPO_ROOT,
    env: {
      ...baseEnv,
      PEARTUBE_STORAGE: storage,
      PEARTUBE_API_PORT: String(apiPort),
      PEARTUBE_API_HOST: '127.0.0.1',
      ...(testnet
        ? { PEARTUBE_BOOTSTRAP: testnet.bootstrap.map((b) => `${b.host}:${b.port}`).join(',') }
        : {}),
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const lines = []
  const rawLogs = []
  const errors = []
  let wake = () => {}
  let signalAt = null
  const out = createInterface({ input: proc.stdout }).on('line', (line) => {
    rawLogs.push(line)
    let parsed = null
    if (line.startsWith('{')) {
      try {
        parsed = JSON.parse(line)
      } catch (parseErr) {
        parsed = { msg: line, parseError: parseErr.message }
      }
    }
    lines.push(parsed && typeof parsed === 'object' ? parsed : { msg: line })
    wake()
  })
  const err = createInterface({ input: proc.stderr }).on('line', (line) => {
    rawLogs.push(line)
    errors.push(line)
    wake()
  })
  const ended = Promise.all([once(proc, 'close'), once(out, 'close'), once(err, 'close')]).then(
    ([[code, signal]]) => {
      const events = lines
        .filter((l) => l.msg === 'probe')
        .map(({ msg: _msg, at, ...e }) => ({
          ...e,
          msAfterSignal: signalAt === null ? null : at - signalAt
        }))
      return {
        code,
        signal,
        events,
        ready: lines.some((l) => l.msg === 'relay ready'),
        errors,
        storage
      }
    }
  )
  let gone = false
  ended.then(() => {
    gone = true
    wake()
  })
  t.after(async () => {
    if (!gone) proc.kill('SIGKILL')
    await ended
    if (testnet) await testnet.destroy()
    if (ownStorage) rmSync(storage, { recursive: true, force: true })
  })

  const waitMatch = async (list, label, match) => {
    const end = Date.now() + 60_000
    for (;;) {
      const hit = list.find(match)
      if (hit) return hit
      if (gone) throw new Error(`The relay ended before: ${label}\n${errors.join('\n')}`)
      if (Date.now() > end) throw new Error(`Timed out: ${label}\n${errors.join('\n')}`)
      await new Promise((resolve) => {
        wake = resolve
        setTimeout(resolve, 250)
      })
    }
  }

  const relay = {
    base: 'http://127.0.0.1:' + apiPort,
    port: apiPort,
    storage,
    logs: rawLogs,
    errors,
    ended,
    seen: (label, match) => waitMatch(lines, label, match),
    seenError: (label, match) => waitMatch(errors, label, match),
    names: () => lines.filter((l) => l.msg === 'probe').map((l) => l.event),
    signal() {
      signalAt = Date.now()
      proc.kill('SIGTERM')
    },
    release() {
      proc.kill('SIGUSR2')
    }
  }
  if (waitReady) await relay.seen('relay ready', (l) => l.msg === 'relay ready')
  return relay
}

export async function callRelayApi(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined
  })
  return { status: res.status, data: await res.json() }
}

export function buildTestFlac(
  tags,
  { audioBytes = 4096, fill = 0x11, pattern = false, vendor = 'peartube-test' } = {}
) {
  const u32 = (n) => {
    const b = Buffer.allocUnsafe(4)
    b.writeUInt32LE(n >>> 0, 0)
    return b
  }
  const enc = (s) => Buffer.from(s, 'utf8')
  const vendorBuf = enc(vendor)
  const entries = Object.entries(tags).map(([k, v]) => enc(`${k}=${v}`))
  const parts = [u32(vendorBuf.length), vendorBuf, u32(entries.length)]
  for (const e of entries) parts.push(u32(e.length), e)
  const comment = Buffer.concat(parts)
  const header = Buffer.from([
    0x84,
    (comment.length >> 16) & 0xff,
    (comment.length >> 8) & 0xff,
    comment.length & 0xff
  ])
  let payload
  if (pattern) {
    payload = Buffer.alloc(audioBytes)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff
  } else {
    payload = Buffer.alloc(audioBytes, fill)
  }
  return Buffer.concat([enc('fLaC'), header, comment, payload])
}

export function writeE2eArtifact(filename, data) {
  const dir = join(REPO_ROOT, 'desktop/target/e2e')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, filename), JSON.stringify(data, null, 2) + '\n')
}
