import { spawn } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const VALID_TIERS = new Set(['0', '1', '2', '3', '4', 'all'])
const VALID_RUNTIMES = new Set(['js', 'rust', 'both'])

function printHelp() {
  console.log(
    [
      'Usage: node test/e2e_unified/run.mjs [options]',
      '',
      'Options:',
      '  --tier=0|1|2|3|4|all    Select test tier to run (default: all)',
      '  --runtime=js|rust|both  Target relay runtime (default: js)',
      '  --help, -h              Show this help message'
    ].join('\n')
  )
}

function parseArgs(argv) {
  let tier = 'all'
  let runtime = 'js'
  let help = false

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      help = true
    } else if (arg.startsWith('--tier=')) {
      tier = arg.slice('--tier='.length)
    } else if (arg.startsWith('--runtime=')) {
      runtime = arg.slice('--runtime='.length)
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }

  if (!VALID_TIERS.has(tier)) throw new Error(`Invalid --tier value: ${tier}`)
  if (!VALID_RUNTIMES.has(runtime)) throw new Error(`Invalid --runtime value: ${runtime}`)
  return { tier, runtime, help }
}

function selectFiles(tier) {
  const entries = readdirSync(HERE).sort()
  const prefix =
    tier === 'all' ? /^tier[0-4]_.*\.test\.js$/ : new RegExp(`^tier${tier}_.*\\.test\\.js$`)
  return entries.filter((name) => prefix.test(name)).map((name) => join(HERE, name))
}

function runNodeTest(files, runtime) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--test', '--test-force-exit', ...files], {
      stdio: 'inherit',
      env: { ...process.env, PEARTUBE_E2E_RUNTIME: runtime }
    })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (signal) resolve(1)
      else resolve(code ?? 1)
    })
  })
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed.help) {
    printHelp()
    return 0
  }
  const files = selectFiles(parsed.tier)
  if (!files.length) {
    console.error(`No test files matched --tier=${parsed.tier} in ${HERE}`)
    return 1
  }
  return runNodeTest(files, parsed.runtime)
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((err) => {
    console.error(err.message || err)
    process.exitCode = 1
  })
