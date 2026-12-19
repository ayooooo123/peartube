// Settings > Share diagnostics on a release phone: the engine's log reaches the owner through the `diagnostics`
// RPC (`GET /v1/diagnostics` on a relay) and the node folder's diagnostics.log, which the Android app reads itself
// when the engine is stuck. Neither may carry a key, a recovery phrase, a token, a home path or a LAN address.
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { logger } from '#logger'
import { createApi } from '../src/http.js'
import { createAcquirer } from '../src/acquire.js'
import { generateMnemonic } from '../src/mnemonic.js'

const KEY = randomBytes(32).toString('hex')
const SEED = randomBytes(32).toString('hex')
const TOKEN = randomBytes(16).toString('hex')
const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const PHRASE24 = generateMnemonic(24)
const JOB = '0b9d4c3e-1111-4a2b-9c3d-5e6f7a8b9c0d'
const SECRETS = [
  KEY,
  SEED,
  TOKEN,
  PHRASE,
  PHRASE24,
  '/Users/alice',
  '192.168.1.20',
  'fe80::1c2b:3a4d:5e6f:7a8b'
]

const tmp = () => mkdtempSync(join(tmpdir(), 'peartube-diagnostics-'))
const settle = () => new Promise((resolve) => setImmediate(resolve))

function assertClean(text, where) {
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `${where} leaks ${secret}`)
  assert.doesNotMatch(text, /[0-9a-f]{64}/i, `${where} leaks a 64-hex key`)
  assert.doesNotMatch(text, /\b(?:[a-z]{3,8} ){11}[a-z]{3,8}\b/, `${where} leaks a 12-word phrase`)
}

// A job left mid-announce: the channel refuses its write, and the refusal names the channel key and a LAN peer.
function refusedAcquirer(t) {
  const file = join(tmp(), 'jobs.json')
  writeFileSync(
    file,
    JSON.stringify([
      {
        jobId: JOB,
        id: 'imdb:tt9900100',
        title: 'Clip',
        plugin: 'http-acquire',
        channel: true,
        status: 'announcing',
        created: 1,
        announce: { type: 'announce', id: JOB, size: 1, sha256: KEY, blobs: KEY, blob: {} }
      }
    ])
  )
  const node = {
    closing: false,
    append: async () => {
      const err = new Error(`channel ${KEY} refused this writer (peer 192.168.1.20:49737)`)
      throw Object.assign(err, { code: 'CHANNEL_NOT_WRITABLE' })
    }
  }
  const acq = createAcquirer(node, file, { concurrency: 1 })
  t.after(() => acq.close())
  return acq
}

test('the diagnostics export names what failed and never a key, phrase, token, home path or LAN address', async (t) => {
  const acquirer = refusedAcquirer(t)
  for (let i = 0; i < 10; i++) await settle()
  logger.error('vault restore failed for seed %s with phrase %s', SEED, PHRASE)
  logger.warn(
    'pair join from fe80::1c2b:3a4d:5e6f:7a8b via 127.0.0.1:9000 failed:',
    new Error(`open /Users/alice/Library/peartube/${KEY}/db failed`)
  )
  logger.info(`imported words: ${PHRASE24}`)
  logger.info(`GET https://debrid.example/dl?token=${TOKEN} with Bearer ${TOKEN}`)

  const api = createApi({
    node: { status: () => ({ writable: false, guest: false, peers: 3, writer: KEY }) },
    acquirer,
    apiToken: TOKEN
  })
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
  t.after(() => api.close())
  const url = `http://127.0.0.1:${api.address().port}/v1/diagnostics`

  assert.equal((await fetch(url)).status, 401, 'the export is the owner’s, like settings')
  const res = await fetch(url, { headers: { authorization: `Bearer ${TOKEN}` } })
  assert.equal(res.status, 200)
  const text = await res.text()
  assertClean(text, 'the diagnostics reply')

  const report = JSON.parse(text)
  assert.deepEqual(report.channel, { writable: false, guest: false, peers: 3 })
  const job = report.jobs.find((j) => j.jobId === JOB)
  assert.equal(job?.status, 'announcing', 'the stuck job is listed with its state')
  const failed = report.log.find((e) => e.area === 'acquire' && e.msg === 'job failed')
  assert.equal(failed?.fields.jobId, JOB, 'the failure names its job')
  assert.equal(failed.fields.code, 'CHANNEL_NOT_WRITABLE')
  assert.match(failed.fields.reason, /channel <secret> refused this writer \(peer <ip>:49737\)/)
  const msgs = report.log.map((e) => e.msg).join('\n')
  assert.match(msgs, /vault restore failed for seed <secret> <phrase>/)
  assert.match(msgs, /pair join from <ip> via 127\.0\.0\.1:9000 failed: Error: open ~\/Library/)
  assert.match(msgs, /token=<secret> with Bearer <secret>/)

  // The file the Android app falls back to: JSON lines in the node folder, the same events, just as clean.
  const { attachLogFile, flush, LOG_FILE } = await import('../src/diagnostics.js')
  const dir = tmp()
  attachLogFile(dir)
  const file = readFileSync(join(dir, LOG_FILE), 'utf8')
  assertClean(file, LOG_FILE)
  const lines = file
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.ok(lines.some((e) => e.msg === 'job failed' && e.fields.jobId === JOB))

  // Size-capped: past the cap the file rotates to one `.1`, so the folder never holds more than two caps.
  for (let i = 0; i < 400; i++) logger.info(`filler ${i} ${'x'.repeat(1000)}`)
  flush()
  assert.ok(existsSync(join(dir, LOG_FILE + '.1')), 'the full file rotated')
  assert.ok(statSync(join(dir, LOG_FILE)).size <= 256 * 1024)
  assert.ok(statSync(join(dir, LOG_FILE + '.1')).size <= 256 * 1024)
})

// The worklet runs on Bare, where `node:fs` maps to bare-fs. A first start has no log file yet.
test('on Bare, the log file is created on a first start and keeps every line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-diag-bare-'))
  const nodeDir = join(dir, 'node')
  const script = join(dir, 'run.mjs')
  writeFileSync(
    script,
    [
      `import { attachLogFile, diagnosticsReport, flush, record } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/diagnostics.js')).href)}`,
      `attachLogFile(${JSON.stringify(nodeDir)})`,
      "record('warn', 'test', 'first start')",
      'flush()',
      'console.log(JSON.stringify(diagnosticsReport().logFile))'
    ].join('\n')
  )
  const run = spawnSync(join(process.cwd(), 'node_modules/.bin/bare'), [script], {
    encoding: 'utf8',
    timeout: 30_000
  })
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(JSON.parse(run.stdout.trim().split('\n').pop()), { active: true, error: null })
  assert.match(readFileSync(join(nodeDir, 'diagnostics.log'), 'utf8'), /first start/)
})

// The cap is on disk bytes: a burst of non-Latin text is up to 3 bytes a character.
test('a burst of multibyte log lines keeps the log file under its 256 KiB cap', async () => {
  assert.ok(
    existsSync(new URL('../src/diagnostics.js', import.meta.url)),
    'src/diagnostics.js exists'
  )
  const { attachLogFile, flush, record, LOG_FILE } = await import('../src/diagnostics.js')
  const dir = mkdtempSync(join(tmpdir(), 'peartube-diag-utf8-'))
  attachLogFile(dir)
  for (let i = 0; i < 150; i++) record('warn', 'test', `${i} ${'字幕'.repeat(750)}`)
  flush()
  for (const name of [LOG_FILE, LOG_FILE + '.1']) {
    const path = join(dir, name)
    if (!existsSync(path)) continue
    assert.ok(statSync(path).size <= 256 * 1024, `${name} is ${statSync(path).size} bytes`)
    for (const line of readFileSync(path, 'utf8').trim().split('\n')) JSON.parse(line)
  }
  assert.match(readFileSync(join(dir, LOG_FILE), 'utf8'), /"149 字幕/)
})
