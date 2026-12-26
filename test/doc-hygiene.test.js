// Mechanical guards against doc bloat, tracked plan/archive folders, PR screenshots,
// stale references, and invariants migrated out of prose.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')

const WALK_SKIP = new Set([
  '.git',
  'node_modules',
  'target',
  'build',
  'dist-wasm-demo',
  'peartube-data',
  'prebuilds',
  'vendor'
])

function listRepoFiles() {
  if (existsSync(join(ROOT, '.git'))) {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    return out.split('\0').filter(Boolean)
  }
  const files = []
  const walk = (relDir) => {
    const abs = relDir ? join(ROOT, relDir) : ROOT
    for (const ent of readdirSync(abs, { withFileTypes: true })) {
      if (WALK_SKIP.has(ent.name)) continue
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name
      if (ent.isDirectory()) walk(rel)
      else files.push(rel)
    }
  }
  walk('')
  return files
}

const DISALLOWED_DOC_PATHS = [
  /^(?:plans?|archives?|docs|scratch|screenshots|\.cursor|\.claude)\//i,
  /^design\/.+\.(?:md|mdx|html)$/i,
  /^\.(?:cursorrules|clinerules|windsurfrules)$/i
]

// The guides the README links. Any other file in docs/ stays blocked, so plans and notes cannot collect there.
const ALLOWED_DOCS = [
  'docs/relay-install.md',
  'docs/settings.md',
  'docs/http-api.md',
  'docs/development.md'
]

const ALLOWED_IMAGE_PATHS = [
  /^android\/[^/]+\/src\/main\/res\//,
  /^ios\/App\/Assets\.xcassets\//,
  /^tvos\/App\/Assets\.xcassets\//,
  /^desktop\/assets\//
]

// Every tracked guide outside vendored code and GitHub templates; AGENTS.md must link each one.
const REPO_AUTHORED_DOCS = listRepoFiles().filter(
  (rel) =>
    rel.endsWith('.md') &&
    rel !== 'AGENTS.md' &&
    !rel.startsWith('.github/') &&
    !rel.split('/').includes('vendor')
)

test('repo tracks no plan/archive/doc-bloat directories or PR screenshots', () => {
  const files = listRepoFiles()
  const blocked = []
  const strayImages = []

  for (const rel of files) {
    if (!ALLOWED_DOCS.includes(rel) && DISALLOWED_DOC_PATHS.some((re) => re.test(rel))) {
      blocked.push(rel)
    }
    if (/\.(?:png|jpe?g|webp|gif)$/i.test(rel) && !ALLOWED_IMAGE_PATHS.some((re) => re.test(rel))) {
      strayImages.push(rel)
    }
  }

  assert.deepEqual(
    blocked,
    [],
    `Tracked plan/archive/doc-bloat paths are disallowed (git history is the archive): ${blocked.join(', ')}`
  )
  assert.deepEqual(
    strayImages,
    [],
    `Tracked screenshots/images outside app asset catalogs are disallowed: ${strayImages.join(', ')}`
  )
})

test('doc-bloat path matchers catch plan/archive/screenshot paths and allow design JSON + app icons', () => {
  for (const bad of [
    'plans/roadmap.md',
    'archive/old.md',
    'docs/notes.md',
    'design/spec.md',
    '.cursor/rule.mdc'
  ]) {
    assert.ok(
      DISALLOWED_DOC_PATHS.some((re) => re.test(bad)),
      `expected ${bad} to be blocked`
    )
  }
  assert.ok(!DISALLOWED_DOC_PATHS.some((re) => re.test('design/tokens.json')))
  assert.ok(ALLOWED_IMAGE_PATHS.some((re) => re.test('android/app/src/main/res/drawable/ic.png')))
  assert.ok(!ALLOWED_IMAGE_PATHS.some((re) => re.test('pr-screenshot.png')))
})

test('AGENTS.md stays a compact router with valid paths and links every surviving repo doc', () => {
  const agents = read('AGENTS.md')
  const lines = agents.split('\n').length
  const bytes = Buffer.byteLength(agents, 'utf8')

  assert.ok(lines <= 45, `AGENTS.md must stay <= 45 lines (got ${lines})`)
  assert.ok(bytes <= 3500, `AGENTS.md must stay <= 3500 bytes (got ${bytes})`)

  for (const doc of REPO_AUTHORED_DOCS) {
    assert.ok(existsSync(join(ROOT, doc)), `expected surviving doc ${doc} to exist`)
    assert.ok(agents.includes(doc), `AGENTS.md must link surviving doc ${doc}`)
  }

  // Every backticked repo path in AGENTS.md must resolve on disk.
  const pathRe =
    /`((?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+\.(?:md|js|mjs|cjs|py|yml|yaml|json|rs|kt|swift|sh)|(?:[a-zA-Z0-9_.-]+\/)+)`/g
  for (const m of agents.matchAll(pathRe)) {
    const raw = m[1]
    if (raw.includes('*') || raw.startsWith('http')) continue
    const target = raw.endsWith('/') ? raw.slice(0, -1) : raw
    assert.ok(existsSync(join(ROOT, target)), `AGENTS.md references missing path: ${raw}`)
  }
})

test('no repo markdown instructs agents to write tracked plan files or per-PR feature summaries', () => {
  const forbidden = [
    /write\s+(?:a\s+)?(?:living\s+)?plan\s+file/i,
    /append\s+(?:a\s+)?per-PR\s+(?:feature\s+)?summar/i,
    /update\s+plans?\//i
  ]
  for (const doc of ['AGENTS.md', ...REPO_AUTHORED_DOCS, '.github/PULL_REQUEST_TEMPLATE.md']) {
    const content = read(doc)
    for (const re of forbidden) {
      assert.doesNotMatch(
        content,
        re,
        `${doc} must not instruct models to maintain tracked plan files or per-PR doc summaries`
      )
    }
  }
})

test('iOS project manifest and Bonjour bridge stay aligned on bundle ID and core Bonjour services', () => {
  const proj = read('ios/project.mjs')
  const bonjour = read('ios/Runtime/Bonjour.swift')

  assert.match(
    proj,
    /PRODUCT_BUNDLE_IDENTIFIER:\s*'com\.peartube\.app\.dev'/,
    'ios/project.mjs must keep com.peartube.app.dev so dev installs sit beside com.peartube.app'
  )
  for (const svc of ['_hyperdht-mdns._udp', '_peartube-cast._tcp']) {
    assert.ok(proj.includes(`'${svc}'`), `ios/project.mjs NSBonjourServices must declare ${svc}`)
    assert.ok(bonjour.includes(`${svc}.`), `ios/Runtime/Bonjour.swift must allowlist ${svc}.`)
  }
})

test('precompressed WASM demo siblings exist, beat raw sizes, and DEPLOY.md references executable function', () => {
  for (const base of [
    'web/assets/peartube_web_lite.wasm',
    'web/assets/peartube_web.wasm',
    'web/assets/peartube_web_h264.wasm',
    'web/assets/peartube_web_h265.wasm',
    'web/assets/peartube_web_vp9.wasm',
    'web/assets/peartube_web_av1.wasm'
  ]) {
    for (const file of [base, `${base}.gz`, `${base}.br`]) {
      assert.ok(existsSync(join(ROOT, file)), `${file} must be committed: run sh web/build.sh`)
    }
    const rawSize = statSync(join(ROOT, base)).size
    const gzSize = statSync(join(ROOT, `${base}.gz`)).size
    const brSize = statSync(join(ROOT, `${base}.br`)).size
    assert.ok(gzSize > 0 && gzSize < rawSize, `${base}.gz must be smaller than raw ${base}`)
    assert.ok(brSize > 0 && brSize < gzSize, `${base}.br must be smaller than ${base}.gz`)
  }

  assert.ok(
    existsSync(join(ROOT, 'web/demo/cf-pages-assets-function.js')),
    'web/demo/cf-pages-assets-function.js must exist as tested code'
  )
  const deploy = read('web/demo/DEPLOY.md')
  assert.ok(
    deploy.includes('web/demo/cf-pages-assets-function.js'),
    'web/demo/DEPLOY.md must reference web/demo/cf-pages-assets-function.js instead of inlining untested JS'
  )
})

test('.prettierignore contains no dead doc directories', () => {
  const ignore = read('.prettierignore')
  assert.doesNotMatch(ignore, /^docs\/$/m, '.prettierignore still lists deleted docs/ directory')
})
