// In-app diagnostics: every logger line and structured event lands, redacted, in a bounded ring and a size-capped
// JSON-lines file in the node storage dir, so a release build can export what went wrong in one tap. The Android app
// reads the file itself when the engine is stuck (DiagnosticsExport.kt), so its name and line shape are a contract.
import b4a from 'b4a'
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'

export const LOG_FILE = 'diagnostics.log'
const RING_MAX = 500
const FILE_MAX = 256 * 1024
const MSG_MAX = 2000
const FIELD_MAX = 500
const FLUSH_MS = 1000

const ring = []
let filePath = null
let fileBytes = 0
let fileError = null
let pending = []
let flushTimer = null

const SECRET_KEY =
  /seed|mnemonic|phrase|secret|token|password|passkey|private|vaultkey|encryptionkey|auth|cookie/i
const HOME = os.homedir()
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Text that may name a user, a device or a credential, replaced before anything is kept. Order matters: paths go before
// the long-run rule, or a home path's user name would survive as a short segment.
const RULES = [
  [/\b[A-Z]:\\Users\\[^\\\s"']+/gi, '~'],
  [/\/(?:Users|home)\/[^/\s"']+/g, '~'],
  [/\/data\/(?:user\/\d+|data)\/[^/\s"']+/g, '<app>'],
  [/\/storage\/emulated\/\d+/g, '<sdcard>'],
  [/\/var\/mobile\/Containers\/Data\/Application\/[^/\s"']+/g, '<app>'],
  [/\bbearer\s+[^\s"']+/gi, 'Bearer <secret>'],
  [
    /([?&;](?:token|key|secret|auth|sig|signature|password|apikey|api_key|access_token)[^=&\s]*=)[^&\s"']+/gi,
    '$1<secret>'
  ],
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>'],
  // 12/24-word recovery phrases: BIP-39 English words are 3-8 letters, and prose of 12 such words always has a shorter one.
  [/\b(?:[a-z]{3,8}[\s,]+){11,}[a-z]{3,8}\b/gi, '<phrase>'],
  // Keys, seeds, discovery keys, hashes and tokens: hex, z-base-32, base64url runs of 32+ with a digit and a letter.
  // No `/` in the run, so a stack frame's module path is not mistaken for one. Job ids (UUIDs) stay.
  [/(?=[\w+=-]*\d)(?=[\w+=-]*[a-z])[\w+=-]{32,}/gi, (m) => (UUID.test(m) ? m : '<secret>')],
  [/\b(?!127\.)(?:\d{1,3}\.){3}\d{1,3}\b/g, '<ip>']
]

// IPv6 (and MAC) addresses: 3+ colons or a `::`, never `::1`. Clock times (12:34:56) have 2 colons and stay.
const IPV6 = /(?<![\w:])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\w:])/gi

export function redact(text) {
  let out = String(text)
  for (const [re, to] of RULES) out = out.replace(re, to)
  // After the fixed rules: a phone's Bare home can be a bare `/data`, which must not shadow the `<app>` rule.
  if (HOME.length > 1) out = out.split(HOME).join('~')
  return out.replace(IPV6, (m) =>
    m === '::1' || (m.split(':').length < 4 && !m.includes('::')) ? m : '<ip>'
  )
}

const LINK =
  /\bhttps?:\/\/(?:[^\s/?#"'<>]*@)?([^\s/?#"'<>]*)[^\s"'<>]*|\bhttps?%3a%2f%2f[^\s"'<>]*|\b(magnet):\?[^\s"'<>]*/gi

// The error text that a job shows and stores: `redact`, and of each link only its host, as the rest can hold a token.
export function jobError(text) {
  const cut = (m, host, magnet) =>
    host && m.endsWith(host) ? host : (host || magnet || 'link') + m.match(/[).,:;\]]*$/)[0]
  return redact(String(text).replace(LINK, cut))
}

function clip(text, max) {
  return text.length > max ? text.slice(0, max) + '…' : text
}

function redactValue(key, value, depth) {
  if (value === null || value === undefined) return value
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (SECRET_KEY.test(key)) return '<redacted>'
  if (value instanceof Error) return clip(redact(errorText(value)), FIELD_MAX)
  if (typeof value !== 'object') return clip(redact(String(value)), FIELD_MAX)
  return depth < 2 ? redactFields(value, depth + 1) : '[object]'
}

function redactFields(fields, depth = 0) {
  if (Array.isArray(fields)) return fields.slice(0, 20).map((v) => redactValue('', v, depth))
  const out = {}
  for (const [k, v] of Object.entries(fields).slice(0, 20)) out[k] = redactValue(k, v, depth)
  return out
}

function errorText(err) {
  const code = err.code ? ` [${err.code}]` : ''
  return `${err.stack || `${err.name}: ${err.message}`}${code}`
}

// The `%s`-style arguments every logger call already passes, as one line.
export function formatArgs(args) {
  const rest = [...args]
  let head = typeof rest[0] === 'string' ? rest.shift() : ''
  head = head.replace(/%[sdifjoO%]/g, (m) => {
    if (m === '%%') return '%'
    return rest.length ? argText(rest.shift()) : m
  })
  return [head, ...rest.map(argText)].filter(Boolean).join(' ')
}

function argText(v) {
  if (v instanceof Error) return errorText(v)
  return typeof v === 'string' ? v : json(v)
}

function json(v) {
  try {
    return JSON.stringify(v)
  } catch (err) {
    return `[unserializable: ${err.message}]`
  }
}

export function record(level, area, msg, fields = null) {
  const event = { ts: new Date().toISOString(), level, area, msg: clip(redact(msg), MSG_MAX) }
  if (fields && typeof fields === 'object' && Object.keys(fields).length)
    event.fields = redactFields(fields)
  ring.push(event)
  if (ring.length > RING_MAX) ring.shift()
  if (!filePath) return event
  pending.push(JSON.stringify(event) + '\n')
  // Errors land at once: the next thing may be the process dying.
  if (level === 'error') flush()
  else if (!flushTimer) {
    flushTimer = setTimeout(flush, FLUSH_MS)
    flushTimer.unref?.()
  }
  return event
}

export function flush() {
  clearTimeout(flushTimer)
  flushTimer = null
  if (!filePath || !pending.length) return
  const lines = pending
  pending = []
  // A burst bigger than the cap keeps its newest whole lines. The cap counts UTF-8 bytes, not characters.
  let bytes = 0
  let from = lines.length
  while (from > 0) {
    const n = b4a.byteLength(lines[from - 1])
    if (bytes + n > FILE_MAX) break
    bytes += n
    from--
  }
  const chunk = lines.slice(from).join('')
  try {
    if (fileBytes + bytes > FILE_MAX) {
      renameSync(filePath, filePath + '.1')
      fileBytes = 0
    }
    appendFileSync(filePath, chunk)
    fileBytes += bytes
  } catch (err) {
    // A removed or full storage dir: the ring keeps going, and the report says why the file stopped.
    fileError = redact(err.message)
    filePath = null
  }
}

// Bare's fs (bare-fs) ignores `throwIfNoEntry`: a log file that does not exist yet throws ENOENT there.
function sizeOf(path) {
  try {
    return statSync(path).size
  } catch (err) {
    if (err.code === 'ENOENT') return 0
    throw err
  }
}

// Called once a node's storage dir is open. Events from before (a failed start, an init error) are written too.
export function attachLogFile(dir) {
  flush()
  const next = join(dir, LOG_FILE)
  if (next === filePath) return
  try {
    mkdirSync(dir, { recursive: true })
    fileBytes = sizeOf(next)
  } catch (err) {
    fileError = redact(err.message)
    return
  }
  filePath = next
  fileError = null
  pending = ring.map((e) => JSON.stringify(e) + '\n')
  flush()
}

export function recentLog() {
  return ring.slice()
}

// The logger every module imports (#logger), teeing into the ring. Debug stays out: it is the chattiest level.
export function withDiagnostics(sink) {
  const tee =
    (level) =>
    (...args) => {
      sink[level](...args)
      record(level, 'log', formatArgs(args))
    }
  return {
    debug: (...args) => sink.debug(...args),
    info: tee('info'),
    warn: tee('warn'),
    error: tee('error'),
    // A structured event: what happened in `area`, with small fields a support reader can filter on. Only a warning or
    // an error also reaches the console: Node's console.info writes to stdout, which CLIs keep for their JSON output.
    event(level, area, msg, fields = null) {
      const e = record(level, area, msg, fields)
      if (level !== 'info') sink[level](`[${area}] ${e.msg}${e.fields ? ' ' + json(e.fields) : ''}`)
    }
  }
}

function runtime() {
  if (typeof Bare !== 'undefined')
    return { name: 'bare', version: Bare.version, versions: { ...Bare.versions } }
  return { name: 'node', version: globalThis.process?.version || '', versions: {} }
}

function jobSummary(job) {
  return redactFields({
    jobId: job.jobId,
    status: job.status,
    error: job.error || null,
    attempts: job.attempts || 0,
    retryAt: job.retryAt || 0,
    bytes: job.bytes || 0,
    total: job.total ?? null,
    plugin: job.plugin || null
  })
}

// The `diagnostics` RPC/HTTP reply. `state` is the peer API's state (src/peer-api.js); `extra` is host context.
export function diagnosticsReport(state = {}, extra = {}) {
  const { node = null, acquirer = null, mirror = null } = state || {}
  let channel = null
  if (node) {
    try {
      const st = node.status()
      channel = { writable: Boolean(st.writable), guest: Boolean(st.guest), peers: st.peers }
    } catch (err) {
      channel = { error: redact(err.message) }
    }
  }
  const jobs = [
    ...(acquirer ? acquirer.list() : state?.fallbackJobs?.() || []),
    ...(mirror?.listProviderJobs?.() || [])
  ]
  flush()
  return {
    format: 1,
    generatedAt: new Date().toISOString(),
    engine: { runtime: runtime(), platform: os.platform(), arch: os.arch() },
    ...redactFields(extra),
    channel,
    jobs: jobs.map(jobSummary),
    logFile: { active: Boolean(filePath), error: fileError },
    log: recentLog()
  }
}
