import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The CLI loads this reporter in Node's test runner, outside the test file's process.
// Only a structured assertion can prove a regression. Stderr only helps name a load error.
export default async function* reporter(source) {
  const failures = new Set()
  let stderr = '',
    passed = false,
    finished
  for await (const { type, data } of source) {
    if (type === 'test:stderr' && stderr.length < 16384)
      stderr += data.message.slice(0, 16384 - stderr.length)
    if (type === 'test:summary') {
      if (data.file) passed ||= data.counts.passed > 0
      else finished = data
    }
    if (type !== 'test:fail' || data.skip || data.todo) continue
    const { failureType, cause } = data.details.error
    if (failureType === 'subtestsFailed') continue // Child failures have their own events.
    if (failureType === 'testTimeoutFailure' || cause?.code === 'ETIMEDOUT') failures.add('timeout')
    else if (failureType === 'testCodeFailure' && cause?.code === 'ERR_ASSERTION')
      failures.add('assertion failure')
    else if (cause?.name === 'SyntaxError') failures.add('syntax error')
    else if (['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(cause?.code))
      failures.add('missing module')
    else if (data.name === process.argv.at(-1)) failures.add('file error')
    else failures.add('other failure')
  }
  if (failures.delete('file error')) {
    if (/\bSyntaxError:/.test(stderr)) failures.add('syntax error')
    else if (/\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b/.test(stderr))
      failures.add('missing module')
    else failures.add('other failure')
  }
  if (!finished) yield 'incomplete run'
  else if (failures.size) yield [...failures].sort().join(' + ')
  else if (!finished.success) yield 'other failure'
  else yield passed ? 'pass' : 'no genuine pass'
}

function runFile(cwd, file) {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT // A proof invoked by a test must start a fresh test runner.
  const run = spawnSync(
    process.execPath,
    ['--test', '--test-force-exit', `--test-reporter=${import.meta.url}`, '--', file],
    { cwd, env, encoding: 'utf8', timeout: 600_000 }
  )
  if (run.error?.code === 'ETIMEDOUT') return 'timeout'
  const verdict = run.stdout?.trim()
  if (
    !verdict ||
    run.error ||
    run.signal ||
    (verdict === 'pass' && run.status !== 0) ||
    (verdict === 'assertion failure' && run.status !== 1)
  )
    return 'incomplete run'
  return verdict
}

const KOTLIN_TEST = /^android\/([\w-]+)\/src\/test\/.+Test\.kt$/
// A changed test path this driver cannot run itself: a node test or e2e script under test/ that is not a runnable
// *.test.js, an iOS XCTest suite, an Android instrumented suite, or a desktop test. Each one has to be named in the
// description, so no test change rides in without a proof or an explicit disposition. Only tests are listed: a
// helper under a test directory (for example Fakes.kt under src/test or src/androidTest) is neither runnable nor a
// test, so it is not demanded — the same rule for both Kotlin test directories, and never an excuse for a change
// beside it.
const UNRUNNABLE_TEST =
  /^(?:test\/.+\.(?:(?:test|e2e)\.(?:js|mjs|cjs)|mjs|cjs)|ios\/Tests\/.+\.swift|android\/[^/]+\/src\/androidTest\/.+Test\.kt|desktop\/tests\/.+)$/
// A path whose change is a test change: a runnable node test, a Kotlin unit test, or a test this driver cannot run.
const TEST_PATH = (file) =>
  (file.startsWith('test/') && file.endsWith('.test.js')) ||
  KOTLIN_TEST.test(file) ||
  UNRUNNABLE_TEST.test(file)
// JUnit and kotlin.test assertions; every other thrown type is not a regression proof.
const ASSERTION =
  /^(?:java\.lang\.AssertionError|org\.junit\.ComparisonFailure|org\.junit\.internal\.ArrayComparisonFailure|junit\.framework\.(?:AssertionFailedError|ComparisonFailure)|org\.opentest4j\.AssertionFailedError)$/

// Reads Gradle's JUnit XML reports for one test file, with the same verdicts as the Node reporter.
export function junitVerdict(reports) {
  const failures = new Set()
  let passed = false
  for (const xml of reports) {
    for (const [, body = ''] of xml.matchAll(/<testcase\b[^>]*?(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
      if (/<skipped\b/.test(body)) continue
      const failed = /<(?:failure|error)\b/.test(body)
      const thrown = [...body.matchAll(/<(?:failure|error)\b[^>]*?\btype="([^"]*)"/g)].map(
        (m) => m[1]
      )
      if (failed && !thrown.length) failures.add('other failure')
      for (const type of thrown)
        failures.add(ASSERTION.test(type) ? 'assertion failure' : 'other failure')
      passed ||= !failed
    }
  }
  if (failures.size) return [...failures].sort().join(' + ')
  return passed ? 'pass' : 'no genuine pass'
}

// Top-level classes of a Kotlin test file; Gradle filters by class, never by file.
function kotlinClasses(text) {
  const pkg = text.match(/^package\s+([\w.]+)/m)?.[1]
  const names = [...text.matchAll(/^(?:(?:public|internal|open|abstract)\s+)*class\s+(\w+)/gm)].map(
    (m) => m[1]
  )
  return names.map((name) => (pkg ? `${pkg}.${name}` : name))
}

// One Gradle run per module and revision. A compile error leaves no report, so it can never prove.
function kotlinResults(tree, files) {
  const verdicts = new Map()
  const modules = Map.groupBy(files, (file) => file.match(KOTLIN_TEST)[1])
  for (const [module, group] of modules) {
    const classes = new Map()
    for (const file of group) {
      const path = join(tree, file)
      const names = lstatSync(path).isFile() ? kotlinClasses(readFileSync(path, 'utf8')) : null
      if (!names) verdicts.set(file, 'not a regular test file')
      else if (!names.length) verdicts.set(file, 'no genuine pass')
      else classes.set(file, names)
    }
    if (!classes.size) continue
    const task =
      module === 'buildSrc' ? ['-p', 'buildSrc', 'test'] : [`:${module}:testDebugUnitTest`]
    const filters = [...classes.values()].flat().flatMap((name) => ['--tests', name])
    const run = spawnSync('./gradlew', ['--console=plain', '--no-daemon', ...task, ...filters], {
      cwd: join(tree, 'android'),
      encoding: 'utf8',
      timeout: 600_000,
      maxBuffer: 64 << 20
    })
    // A killed or failed process may leave reports from a partial run: never read them.
    const abnormal =
      run.error?.code === 'ETIMEDOUT'
        ? 'timeout'
        : run.error || run.signal
          ? 'incomplete run'
          : null
    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`
    const dir = join(
      tree,
      'android',
      module,
      'build',
      'test-results',
      module === 'buildSrc' ? 'test' : 'testDebugUnitTest'
    )
    const reports = existsSync(dir) ? readdirSync(dir) : []
    const owns = (names, r) =>
      names.some((n) => r === `TEST-${n}.xml` || r.startsWith(`TEST-${n}$`))
    const found = new Map()
    for (const [file, names] of classes) {
      const own = reports.filter((r) => owns(names, r))
      if (abnormal) found.set(file, abnormal)
      else if (own.length)
        found.set(file, junitVerdict(own.map((r) => readFileSync(join(dir, r), 'utf8'))))
      else
        found.set(file, /Compilation error|^e: /m.test(output) ? 'compile error' : 'incomplete run')
    }
    // When selected tests fail, Gradle fails the run with exactly this one error, and a report shows the failure.
    // Any other error, alone or beside failed tests (a crashed test JVM, a second failed task), a failed run
    // with only clean reports, or a failed report that no selected class owns (an executor error), broke the
    // run: its reports prove nothing.
    const selected = [...classes.values()].flat()
    const testsFailed =
      output.includes(
        `FAILURE: Build failed with an exception.\n\n* What went wrong:\nExecution failed for task '${module === 'buildSrc' ? ':test' : `:${module}:testDebugUnitTest`}'.\n> There were failing tests.`
      ) && output.match(/^\* What went wrong:$/gm).length === 1
    const broken =
      run.status !== 0 &&
      !(
        testsFailed &&
        [...found.values()].some((v) => v.includes('failure')) &&
        !reports.some(
          (r) =>
            r.endsWith('.xml') &&
            !owns(selected, r) &&
            /<(?:failure|error)\b/.test(readFileSync(join(dir, r), 'utf8'))
        )
      )
    for (const [file, verdict] of found)
      verdicts.set(
        file,
        broken && (verdict === 'pass' || verdict.includes('assertion')) ? 'other failure' : verdict
      )
    if (run.status !== 0)
      console.error(
        output
          .split('\n')
          .filter((l) => /^e: |FAILED|What went wrong/.test(l))
          .slice(0, 20)
          .join('\n')
      )
  }
  return files.map((file) => verdicts.get(file))
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

function resultsAt(root, tree, revision, { files, kotlin }, overlay) {
  git(root, 'worktree', 'add', '--quiet', '--detach', tree, revision)
  try {
    if (overlay)
      git(
        tree,
        '--literal-pathspecs',
        'restore',
        '--source',
        overlay,
        '--worktree',
        '--',
        ...files,
        ...kotlin
      )
    let node = []
    if (files.length) {
      execFileSync('npm', ['ci', '--no-audit', '--no-fund'], {
        cwd: tree,
        stdio: ['ignore', 'ignore', 'inherit']
      })
      node = files.map((file) =>
        lstatSync(join(tree, file)).isFile() ? runFile(tree, file) : 'not a regular test file'
      )
    }
    return [...node, ...kotlinResults(tree, kotlin)]
  } catch (error) {
    console.error(`Cannot prepare tests at ${revision}: ${error.message}`)
    return [...files, ...kotlin].map(() => 'setup failed')
  } finally {
    git(root, 'worktree', 'remove', '--force', tree)
  }
}

// Unrunnable: ios/Tests/WorkerRestartTests.swift -- The XCTest suite needs Xcode and a simulator, which this driver
// has none of. The reason names what runs the file instead. The path must be one of the changed unrunnable paths and
// the line must read "Unrunnable: <path> -- <reason>": a bare path, a typo or a line without " -- " names nothing.
// Every directive line is validated on its own: one malformed line fails the body, so a well-formed line can never
// hide a bad one.
function unrunnable(lines, paths) {
  const named = new Set()
  const invalid = []
  const sorted = [...paths].sort((a, b) => b.length - a.length)
  for (const line of lines) {
    if (!line.startsWith('Unrunnable:')) continue
    const rest = line.slice('Unrunnable:'.length).trim()
    const file = sorted.find((p) => rest.startsWith(`${p} -- `))
    const reason = file ? rest.slice(file.length + ' -- '.length).trim() : ''
    if (!file || !/[\p{L}\p{N}]/u.test(reason)) {
      invalid.push(line)
      continue
    }
    named.add(file)
  }
  return { named, invalid }
}

// Passes-on-main: test/a.test.js, test/b.test.js -- Both guard existing behaviour.
// Every path before the delimiter must be a changed test file and the reason after it must say something. A bare
// list, a stray word, a nonexistent path or a line with no delimiter names nothing: the line is ignored and the
// finding it would have excused stays red, because a disposition disposes of exactly what it names.
function passesOnMain(lines, files) {
  const named = new Set()
  const paths = [...files].sort((a, b) => b.length - a.length)
  for (const line of lines) {
    if (!line.startsWith('Passes-on-main:')) continue
    const body = line.slice('Passes-on-main:'.length).trim()
    const delimiter = body.match(/\s(?:--|—|–)\s/)
    const list = delimiter ? body.slice(0, delimiter.index).trim() : ''
    const reason = delimiter ? body.slice(delimiter.index + delimiter[0].length).trim() : ''
    const group = []
    let rest = list
    for (;;) {
      const file = paths.find(
        (p) => rest.startsWith(p) && (!rest[p.length] || /[\s,:]/.test(rest[p.length]))
      )
      if (!file) break
      group.push(file)
      rest = rest.slice(file.length).replace(/^[\s,:]+/, '')
    }
    // A leftover after the last path is a typo, not the reason; no delimiter or an empty reason names nothing.
    if (!group.length || rest || !/[\p{L}\p{N}]/u.test(reason)) {
      console.error(`Ignoring invalid exception: ${line}`)
      continue
    }
    for (const file of group) named.add(file)
  }
  return named
}

async function description(pr) {
  const token = process.env.PROOF_BODY_TOKEN
  delete process.env.PROOF_BODY_TOKEN // npm and the tests do not need the API credential.
  if (!pr || !token) return pr?.body ?? ''
  const url = `${process.env.GITHUB_API_URL}/repos/${process.env.GITHUB_REPOSITORY}/pulls/${pr.number}`
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
  if (!response.ok)
    throw new Error(`Cannot read the current PR description: HTTP ${response.status}`)
  return (await response.json()).body ?? ''
}

async function proof(base, head, pr) {
  const root = git(process.cwd(), 'rev-parse', '--show-toplevel').trim()
  const commit = (ref) =>
    git(root, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim()
  base = commit(base)
  head = commit(head)
  // Three dots select only the PR's changes. The base run still uses the exact base SHA.
  // Disabling rename detection keeps both the old (deleted) path and the new (added) path.
  const changes = git(
    root,
    'diff',
    '--no-renames',
    '--name-status',
    '-z',
    `${base}...${head}`,
    '--'
  ).split('\0')
  const files = [],
    kotlin = [],
    unproven = [],
    removed = []
  let codeChanged = false
  for (let i = 0; i + 1 < changes.length; i += 2) {
    const status = changes[i]
    const file = changes[i + 1]
    codeChanged ||= /^(src|bin|android|ios|desktop)\//.test(file)
    if (status === 'D') {
      // A deletion is a change, not an absence of one. A removed test path is seen here, so it can never fall
      // into the "Skipping proof" branch below; it is named like a test this driver cannot run.
      if (TEST_PATH(file)) removed.push(file)
      continue
    }
    if (file.startsWith('test/') && file.endsWith('.test.js')) files.push(file)
    else if (KOTLIN_TEST.test(file)) kotlin.push(file)
    else if (UNRUNNABLE_TEST.test(file)) unproven.push(file)
  }
  const lines = (await description(pr)).split(/\r?\n/)
  // A path this driver cannot run gets no base/head row, so it has to be named. Validate every disposition before
  // any early return, so a No-proof reason or a test-only change cannot let a test change ride in unnamed.
  // An Unrunnable: disposition disposes of that named test file and nothing else: it must never satisfy the proof
  // requirement for a changed src/ file, which still needs a runnable test that fails on base and passes on head,
  // or its own No-proof: reason.
  const { named, invalid } = unrunnable(lines, [...unproven, ...removed])
  const unnamed = unproven.filter((file) => !named.has(file))
  if (unnamed.length) {
    console.error(
      `No proof or disposition for ${unnamed.join(', ')}: this driver runs test/*.test.js and the Kotlin tests. ` +
        'Name each path in the description as "Unrunnable: <path> -- <what runs it instead>".'
    )
    return 1
  }
  // A well-formed line cannot hide a malformed one: every Unrunnable: line must parse on its own.
  if (invalid.length) {
    console.error(
      `Invalid disposition, expected "Unrunnable: <changed path> -- <what runs it instead>": ${invalid.join('; ')}`
    )
    return 1
  }
  const all = [...files, ...kotlin]
  // A removed test path is a change, not an absence of one, and every one of them is checked here - before
  // anything branches on the runnable tests - because a disposition disposes of exactly the path it names: a
  // proof for one changed test never stands in for another path, so a runnable test that changed beside an
  // unnamed deletion does not excuse it.
  const undisposed = removed.filter((file) => !named.has(file))
  if (undisposed.length) {
    console.error(
      `No disposition for ${undisposed.join(', ')}: a removed test path is a change, not an absence of one. ` +
        'Name each path in the description as "Unrunnable: <path> -- <why it was removed>".'
    )
    return 1
  }
  // A changed test is gated even when no code changed: a test-only change must be a proof or a disposition, never
  // a silent pass. Only a change with nothing under code or tests skips.
  if (!codeChanged && !all.length && !unproven.length) {
    console.log(
      'No changes under src/, bin/, android/, ios/ or desktop/ and no changed test. Skipping proof.'
    )
    return 0
  }
  if (!all.length) {
    // Only unrunnable tests changed, with no runnable one. An Unrunnable: disposition disposes of the test file it
    // names and nothing else: it never satisfies the proof requirement for a changed src/ file, which still needs a
    // runnable test that fails on base and passes on head, or its own No-proof: reason.
    if (unproven.length && !codeChanged) return 0
    const reason = lines.find(
      (line) => line.startsWith('No-proof:') && /[\p{L}\p{N}]/u.test(line.slice('No-proof:'.length))
    )
    console.log(
      reason || 'Code changed without a new or modified test. Add a test or a No-proof: reason.'
    )
    return reason ? 0 : 1
  }

  const exceptions = passesOnMain(lines, all)
  const temp = mkdtempSync(join(tmpdir(), 'ci-proof-'))
  try {
    const before = resultsAt(root, join(temp, 'base'), base, { files, kotlin }, head)
    const after = resultsAt(root, join(temp, 'head'), head, { files, kotlin })
    let ok = true
    console.log('file | expected on base | result on base | result on head')
    for (const [i, file] of all.entries()) {
      const exempt = exceptions.has(file)
      const mismatch = before[i] !== (exempt ? 'pass' : 'assertion failure') || after[i] !== 'pass'
      const name = JSON.stringify(file).slice(1, -1).replaceAll('|', '\\|')
      console.log(
        `${mismatch ? 'MISMATCH ' : ''}${name} | ${exempt ? 'passes (Passes-on-main)' : 'fails by assertion'} | ${before[i]} | ${after[i]}`
      )
      if (mismatch) ok = false
    }
    return ok ? 0 : 1
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  try {
    if (process.argv.length === 4) process.exitCode = await proof(process.argv[2], process.argv[3])
    else if (process.argv.length === 2 && process.env.GITHUB_EVENT_PATH) {
      const { pull_request: pr } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
      process.exitCode = await proof(pr.base.sha, pr.head.sha, pr)
    } else
      throw new Error(
        'Use node scripts/ci-proof.mjs BASE HEAD or supply a pull_request event in GITHUB_EVENT_PATH.'
      )
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
